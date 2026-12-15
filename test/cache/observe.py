"""Offline only. Read classified step receipts. Never write to the session."""
import argparse
import csv
import json
from collections import Counter, defaultdict


def number(row, key):
    value = row.get(key)
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal():
        raise ValueError(f"invalid {key}")
    return int(value)


def classify(row):
    read, miss = number(row, "read"), number(row, "input")
    missing, replaced = number(row, "missing"), number(row, "replaced")
    if missing not in (0, 1) or replaced not in (0, 1) or (missing and read):
        raise ValueError("inconsistent usage flags")
    if missing or row.get("gap") != "0" or read + miss == 0 or row.get("retry", "0") != "0":
        return "unknown"
    if row["group"] != "plain" or replaced:
        return "boundary"
    return "low" if read * 5 < read + miss else "other"


def observe(rows):
    """Aggregate by run and model. Adjacent usage alone cannot establish TTL."""
    groups = defaultdict(Counter)
    prior = {}
    for row in rows:
        key = row["base"], row["model"]
        series = key + (row["task"],)
        if not all(k and k.strip() for k in series):
            raise ValueError("missing series identity")
        counts = groups[key]
        turn, step = number(row, "turn"), number(row, "step")
        read, miss = number(row, "read"), number(row, "input")
        state = classify(row)
        counts["steps"] += 1
        counts["read"] += read
        counts["uncached"] += miss
        counts["missing"] += number(row, "missing")
        counts["explicit_zero"] += int(not number(row, "missing") and not read)
        counts["after_cut"] += int(row["group"] == "cut")
        counts["between_turns"] += int(row["group"] == "between")
        counts[state] += 1
        last = prior.get(series)
        # A between-turn observation is never used for ranking. A cold read
        # with a verified common prefix still cannot identify the cause.
        # Never infer stable routing or prefix overlap from the task id.
        context = tuple(row.get(k) for k in ("provider", "route", "config", "prefix"))
        reusable = number(row, "reusable") if row.get("reusable") else 0
        if reusable > read + miss:
            raise ValueError("prefix exceeds receipt")
        low_prefix = bool(all(context) and state == "low" and read * 5 < reusable)
        repeated = False
        if last:
            prev_turn, prev_step, prev_state, prev_context, prev_low = last
            if (turn, step) <= (prev_turn, prev_step):
                raise ValueError("duplicate or unordered step")
            if row["group"] == "between" and turn == prev_turn + 1:
                same = all(context) and context == prev_context
                if (same and reusable and state == "boundary" and row["replaced"] == "0"
                        and row.get("idle_ms")):
                    counts["measured_boundaries"] += 1
                    counts["idle_ms"] += number(row, "idle_ms")
                    counts["prefix_tokens"] += reusable
                    counts["prefix_read"] += min(read, reusable)
                else:
                    counts["unknown_boundaries"] += 1
            adjacent = turn == prev_turn and step == prev_step + 1
            if adjacent and prev_state == "low" and state in ("low", "other"):
                counts["low_with_next"] += 1
                counts["next_above_90"] += int(read * 10 > 9 * (read + miss))
                if state == "low":
                    counts["low_pair"] += 1
                    repeated = prev_low and low_prefix and context == prev_context
                    if repeated:
                        counts["comparable_low_pair"] += 1
        prior[series] = (turn, step, state, context, low_prefix)
        # Same-snapshot estimates only. A record without alternatives has
        # no counterfactual evidence, even if it has a complete usage receipt.
        if row.get("options"):
            options = json.loads(row["options"])
            choices = compare(options, baseline=0, single_low=state == "low", repeated_low=repeated)
            counts["snapshots"] += 1
            for policy, i in choices.items():
                counts[policy + "_changes"] += int(i != 0)
                for k in ("saved", "rewrite", "hot_loss"):
                    counts[policy + "_" + k] += options[i][k]
    return [{"base": base, "model": model, **stats} for (base, model), stats in sorted(groups.items())]


def compare(options, *, baseline, single_low, repeated_low):
    """Only consider prevalidated alternatives differing in prefix cost.

    The caller has already enforced all structural, backup, growth, repeat,
    gain and rewrite limits. Never feed the result back to the engine.
    """
    if not isinstance(options, list) or not 0 <= baseline < len(options):
        raise ValueError("missing baseline")
    for o in options:
        if not isinstance(o, dict) or o.get("eligible") is not True or any(type(o.get(k)) is not int or o[k] < 0
                                            for k in ("saved", "rewrite", "hot_loss")):
            raise ValueError("unverified candidate")
        if o["rewrite"] > o["saved"]:
            raise ValueError("rewrite exceeds gain")
    if repeated_low and not single_low:
        raise ValueError("inconsistent low state")
    best = max(range(len(options)), key=lambda i: (
        options[i]["saved"] - options[i]["rewrite"] - options[i]["hot_loss"], i == baseline))
    return {"baseline": baseline, "single": best if single_low else baseline,
            "repeated": best if repeated_low else baseline}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv", help="classified step receipts, one row per completed model step")
    args = parser.parse_args()
    with open(args.csv, encoding="utf-8", newline="") as f:
        print(json.dumps(observe(csv.DictReader(f)), indent=2))
