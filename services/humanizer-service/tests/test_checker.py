"""humanize_check: what the agent's loop is told about its own rewrite."""

import unittest

from breadboard_humanizer.checker import blocks, check_rewrite

from .test_server import FakeDetector

SLOP = (
    "In today's fast-paced world, it is important to delve into the many benefits that regular "
    "exercise can provide. According to the World Health Organization, adults should aim for at "
    "least 150 minutes of moderate aerobic activity per week to stay healthy and strong."
)
HUMAN = (
    "Exercise keeps you fit, sure. Less obvious is how little it takes to matter. The World Health "
    "Organization's figure is 150 minutes of moderate aerobic activity a week, and at that level the "
    "risk of several diseases drops noticeably for most adults."
)
SECOND = (
    "Remote work also benefits from a dedicated workspace, which helps you delve into focused work and "
    "separate your job from the rest of your life at home in a meaningful way for everyone involved."
)


def codes(paragraph):
    return [flag["code"] for flag in paragraph["flags"]]


class BlocksTest(unittest.TestCase):
    def test_code_fences_stay_whole_and_headings_are_their_own_block(self):
        text = "# Title\n\nSome prose here.\n\n```py\nx = 1\n\ny = 2\n```\n\n| a | b |\n|---|---|"
        self.assertEqual([kind for kind, _ in blocks(text)], ["heading", "prose", "code", "table"])


class CheckTest(unittest.TestCase):
    def setUp(self):
        self.detector = FakeDetector()

    def check(self, original, rewrite):
        return check_rewrite(original, rewrite, self.detector)

    def test_a_good_rewrite_is_done(self):
        report = self.check(SLOP, HUMAN)
        self.assertTrue(report["done"], report)
        self.assertEqual(report["paragraphs"][0]["aiLikelihood"], {"original": 0.97, "rewrite": 0.12})
        self.assertEqual(report["overall"], {"original": 0.97, "rewrite": 0.12})

    def test_a_paragraph_that_still_reads_machine_written_is_listed_for_revision(self):
        report = self.check(SLOP + "\n\n" + SECOND, HUMAN + "\n\n" + SECOND)
        self.assertEqual(report["revise"], [1])
        self.assertFalse(report["done"])

    def test_a_dropped_name_is_a_fact_flag_with_the_value(self):
        rewrite = HUMAN.replace("World Health Organization's", "WHO's")
        flag = next(f for f in self.check(SLOP, rewrite)["paragraphs"][0]["flags"] if f["code"] == "literal_removed")
        self.assertEqual(flag["severity"], "fact")
        self.assertIn("World Health Organization", flag["values"])

    def test_an_invented_number_is_a_fact_flag(self):
        report = self.check(SLOP, HUMAN.replace("150 minutes", "180 minutes"))
        self.assertIn("literal_invented", codes(report["paragraphs"][0]))
        self.assertEqual(report["revise"], [0])

    def test_a_negation_change_is_for_review_not_revision(self):
        original = "We have enough budget to finish the work properly and on time this quarter, which the team agreed on in the planning meeting last week after a long debate."
        rewrite = "The budget isn't a reason to stop watching costs, but it is enough to finish properly and on time this quarter, as agreed in last week's planning meeting."
        report = self.check(original, rewrite)
        flag = next(f for f in report["paragraphs"][0]["flags"] if f["code"] == "negation_changed")
        self.assertEqual(flag["severity"], "meaning")
        self.assertIn("added: not", flag["values"])
        self.assertEqual(report["review"], [0])
        self.assertNotIn(0, report["revise"])

    def test_a_dropped_hedge_is_named(self):
        report = self.check("This could be useful for the project.", "This is useful for the project.")
        flag = next(f for f in report["paragraphs"][0]["flags"] if f["code"] == "hedge_dropped")
        self.assertEqual(flag["values"], ["could"])

    def test_an_added_em_dash_must_be_fixed(self):
        report = self.check("The plan works. We start Monday.", "The plan works — we start Monday.")
        self.assertIn("em_dash", codes(report["paragraphs"][0]))
        self.assertEqual(report["revise"], [0])

    def test_a_changed_rating_is_a_fact(self):
        report = self.check("Market volume: Mid", "Market volume: High")
        self.assertIn("rating_changed", codes(report["paragraphs"][0]))

    def test_code_and_headings_must_not_change(self):
        original = "# Setup\n\n```sh\nnpm run build\n```"
        report = self.check(original, "# Setting up\n\n```sh\nnpm run dev\n```")
        self.assertEqual([codes(p) for p in report["paragraphs"]],
                         [["protected_block_changed"], ["protected_block_changed"]])

    def test_merged_paragraphs_are_a_document_flag_and_facts_are_still_checked(self):
        report = self.check(SLOP + "\n\n" + SECOND, HUMAN.replace("150", "160") + " " + SECOND)
        document = [f["code"] for f in report["documentFlags"]]
        self.assertIn("paragraphs_changed", document)
        self.assertIn("literal_invented", document)
        self.assertFalse(report["done"])

    def test_without_a_detector_the_flags_still_come_back(self):
        report = check_rewrite(SLOP, HUMAN.replace("150", "160"), None)
        self.assertFalse(report["detectorAvailable"])
        self.assertIsNone(report["paragraphs"][0]["aiLikelihood"]["rewrite"])
        self.assertIn("literal_invented", codes(report["paragraphs"][0]))

    def test_an_unchanged_rewrite_says_so(self):
        report = self.check(HUMAN, HUMAN)
        self.assertIn("unchanged", [f["code"] for f in report["documentFlags"]])

    def test_the_detector_is_called_once(self):
        self.check(SLOP + "\n\n" + SECOND, HUMAN + "\n\n" + SECOND)
        self.assertEqual(len(self.detector.calls), 1)
