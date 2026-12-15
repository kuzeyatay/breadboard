# Intuition and math in the same answer

12 December 2026

A reader who asks why a capacitor charges more slowly should see what changes in the circuit and which part of the equation changes with it. In the baseline conversation, Bread spent two replies describing the voltage difference. The revised first reply wrote the current as `I = (V_supply − V_C) / R`, then predicted what happens halfway to the supply voltage. At 5 V on the capacitor and a 10 V supply, the resistor sees half its initial voltage. Current halves too.

## What was missing

A local screen found 831 saved question and answer pairs using technical vocabulary and short question patterns. Of those, 119 mentioned current, ions, voltage, capacitors or membranes. Only 77 had even a simple relation marker such as an equals or approximation sign. A sign alone is weak evidence. Some replies gave a voltage value or a symbol without connecting it to the direction of the current. Other questions needed only words. The screen located examples for review and cannot measure correctness.

We used new numbers and synthetic passages to test those patterns. No saved user chats were sent to the model. The same compact chat instructions cover Terminal, Garden, Quartz and the direct text routes. Additional question-specific guidance uses one short cue. The new behavior adds no second generation step.

## Why these checks

- [Kuo and colleagues](https://onlinelibrary.wiley.com/doi/full/10.1002/sce.21043) analyzed how students used physical meaning during algebra. The useful test here is whether the relationship explains a prediction, such as what happens when the initial voltage changes.
- [Hofmann and colleagues](https://journals.aps.org/prper/abstract/10.1103/mb7q-kf2s) studied 67 first-year physics students. Their intervention improved performance on dimensional and special-case analysis. Results for the other strategies were less conclusive. This motivated unit conversions and checks at zero, at equality and after changing a single parameter.
- [Badeau and colleagues](https://journals.aps.org/prper/abstract/10.1103/PhysRevPhysEducRes.13.020112) found benefits for self-explanation and some comparisons of worked examples. The conversations test whether Bread explains a missing step and whether the same explanation carries to a changed case. These studies did not evaluate Bread.

## What changed in the trials

Across iterations the runner recorded 188 generated answers including retests and partial runs. The final set uses 12 complete conversations with 82 answers. Five to eight questions follow one situation at a time. Each exchange used GPT-6.2-sol at max effort through the local ChatMock endpoint with an isolated Terminal Super Agent prompt, a synthetic capability inventory, no personal profile and tool calls disabled. One case used the production highlighted-text prompt. Each turn received its actual preceding questions and answers. The test did not run through the live desktop UI.

The baseline got six of eight numerical checkpoints right across three conversations. It reported the pump current as 0.080 fA, repeated that scale for the channels and only corrected itself on turn six. Subsequent runs gave 80 fA or 0.080 pA. The checker now treats each answer independently. It also checks for mutually inconsistent orders of magnitude in the pump result. A second issue emerged when Bread derived a feedback gain using another numerical example. The revision now starts from the input difference and rearranges it explicitly. In the highlighted passage, the direction of potassium current is justified immediately by the sign of the voltage difference.

All 22 numerical checkpoints matched in the final set, including the same eight baseline checks. The median response was about 75 whitespace-separated words including mathematical notation. One response exceeded 200. All ten technical openings included mathematical notation, and the two personal conversations stayed free of equations. The final requests for words alone were honored. These are descriptive results for this sample. There was no blind user study.

Two gateway interruptions occurred. The affected cases were either rerun in full or resumed from identical saved turns. The final sample uses the latest complete version per case. No later correction was substituted for an earlier answer.

The shared instructions fell from 567 to 555 tokens. The mean per-question cue on the same 761 saved questions fell from 13.1 to 12.3 tokens. The plain-chat request fixture measured 14,080 tokens including tool schemas, with one stable prefix across the eight scenarios. These counts exclude history, retrieved material and replies. End-to-end latency and billing were outside this test.

## What to inspect in the conversations

| Conversation | Result to check |
|---|---|
| Charging | With a 5 V supply, 2 kΩ and 100 µF, the initial slope is 25 V/s. After 0.2 s the answer changes from 3.16 V to 3.90 V when the initial voltage changes from 0 to 2 V. [RC circuits](https://openstax.org/books/college-physics/pages/21-6-dc-circuits-containing-resistors-and-capacitors) |
| Selected passage | With outward current positive, the sign of `g(V − E)` explains the direction. At 0 mV the initial current is +160 pA and the initial slope is −8 mV/ms. At the reversal voltage, doubling conductance leaves zero current. [Passive membrane model](https://neuronaldynamics.epfl.ch/online/Ch1.S3.html) |
| Pump | Each cycle moves one net positive charge out. At 500 cycles per millisecond, multiplying 500,000 by the [elementary charge](https://physics.nist.gov/cuu/Constants/Value/e.html) gives about +80 fA. Other currents must sum to −80 fA at steady voltage. |
| Classifier | Moving along the boundary leaves the score unchanged. Multiplying weights and bias by −2 reverses the sign of a nonzero score. The point stays 1.4 units from the line. |
| Feedback | The revised derivation shows how comparing the input with a fraction of the output gives `A/(1 + Aβ)`. Halving the raw gain changes the result by about 0.98%. A separate approximation is exactly 1% high at loop gain 100. [Feedback model](https://eng.libretexts.org/Bookshelves/Electrical_Engineering/Electronics/Operational_Amplifiers%3A_Theory_and_Practice_%28Roberge%29/01%3A_Background_and_Objectives/1.02%3A_The_Closed-loop_Gain_of_an_Operational_Amplifier) |
| Turning | One factor of speed is the length of the velocity arrow. The other enters through how quickly it rotates. Doubling both speed and radius doubles the acceleration. [Circular motion](https://openstax.org/books/college-physics/pages/6-2-centripetal-acceleration) |
| Learning | For the specified quadratic loss, the error is multiplied by `1 − 2η`. A step of 1 oscillates. The convergence interval excludes both endpoints. |
| Spam | The relevant group is the flagged mail. At 1% prevalence about 15.4% of flags are correct. At 10% prevalence about 66.7% are correct. |
| Search | Distinguishes ten halvings from inspecting an eleventh candidate, including the case of a missing key. |
| Dutch | A moving siren gives 660 Hz approaching and 550 Hz receding. The final request asks for words alone. |
| Conversation controls | A personal message about math stays personal. A separate imagined shop conversation ends with an eight-word sign. |

## How to repeat the checks

Use the [dialogue runner](README.md#test-whole-conversations) with the case names below. Each conversation carries forward the actual generated replies. The questions are fixed so different versions face the same corrections and follow-ups.

```text
charging classifier membrane inferenceChain feedbackLoop algorithm motion plainControl excerpt slopeSign everydayMath dutchMath
```

The numerical checker tests selected values and units. It is a screening tool. A reviewer still needs to check the assumptions, interpretation, signs, continuity, relevance and how much work the reader must do. A few answers still give more detail than necessary, especially the first gradient descent example. The source change cannot guarantee arithmetic accuracy or a specific response length.
