import json
import unittest

from observe import observe


def row(step, **extra):
    return dict(dict(base="test", model="M", task="1", turn="1", step=str(step),
                     read="1", input="99", missing="0", replaced="0", gap="0",
                     group="plain", provider="P", route="R", config="C", prefix="same",
                     reusable="90"), **extra)


options = json.dumps([dict(eligible=True, saved=0, rewrite=0, hot_loss=0),
                      dict(eligible=True, saved=15000, rewrite=9000, hot_loss=1024)])


class CacheTests(unittest.TestCase):
    def test_ranking_only_on_valid_pair(self):
        report, = observe([row(1, options=options), row(2, options=options)])
        self.assertEqual(report["single_changes"], 2)
        self.assertEqual(report["repeated_changes"], 1)
        self.assertEqual(report["repeated_saved"], 15000)
        self.assertEqual(report["repeated_rewrite"], 9000)
        self.assertEqual(report["repeated_hot_loss"], 1024)
        self.assertEqual(report["baseline_changes"], 0)

    def test_unknown_or_discontinuity_resets_streak(self):
        for extra in (dict(route="other"), dict(config="other"), dict(provider="P2"),
                      dict(prefix="changed"), dict(prefix=""), dict(replaced="1"),
                      dict(turn="2"), dict(group="cut"), dict(group="start"),
                      dict(group="between"), dict(retry="1"), dict(gap="42"),
                      dict(missing="1", read="0"), dict(reusable=""), dict(reusable="1")):
            with self.subTest(extra=extra):
                report, = observe([row(1), row(2, options=options, **extra)])
                self.assertEqual(report["repeated_changes"], 0)
        report, = observe([row(1), row(4, options=options)])
        self.assertEqual(report["repeated_changes"], 0)

    def test_missing_and_zero_are_distinct(self):
        report, = observe([row(1, read="0", missing="1"), row(2, read="0"), row(3, read="99", input="1")])
        self.assertEqual((report["missing"], report["explicit_zero"]), (1, 1))
        self.assertEqual(report["next_above_90"], 1)
        self.assertNotIn("snapshots", report)

    def test_untrusted_or_bad_inputs_fail(self):
        for item in (row(1), row(2, missing="1"), row(2, reusable="101"), row(2, input="-1"),
                     row(2, options='[{"eligible":false}]')):
            with self.assertRaises(ValueError):
                observe([row(1), item])

    def test_250_steps_then_new_turn_does_not_trigger_rewrite(self):
        for idle, prefix, read in (("0", "same", "90"), ("600000", "same", "0"), ("0", "other", "0")):
            history = [row(i, read="90", input="10") for i in range(1, 251)]
            history.append(row(1, group="between", turn="2", prefix=prefix, idle_ms=idle,
                               read=read, input=str(100 - int(read)), options=options))
            result, = observe(history)
            self.assertEqual(result["between_turns"], 1)
            self.assertEqual(result["repeated_changes"], 0)
            self.assertEqual(result["single_changes"], 0)
            if prefix == "same":
                self.assertEqual(result["prefix_read"], int(read))
                self.assertEqual(result["idle_ms"], int(idle))
            else:
                self.assertEqual(result["unknown_boundaries"], 1)

    def test_expensive_rewrite_and_ties_do_not_win(self):
        expensive = json.loads(options)
        expensive[1]["hot_loss"] = 7000
        result, = observe([row(1), row(2, options=json.dumps(expensive))])
        self.assertEqual(result["repeated_changes"], 0)
        expensive[1]["hot_loss"] = 6000
        result, = observe([row(1), row(2, options=json.dumps(expensive))])
        self.assertEqual(result["repeated_changes"], 0)
