# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 04:51 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 3)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 7)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 8)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| lever | view or none | view | Move the push point and watch how the force needed to balance the load changes. |
| sourdough | none | none | not_helpful |
| steam-history | none or photos | none | Newcomen steam engine, Watt separate condenser |
| em-induction | view | view | Slide the magnet through the coil and watch the current reverse when you reverse its motion. |
| em-lorentz | view | view | Adjust the electron's speed and magnetic field strength to see how its circular path changes. |
| em-field-wire | view | view | Adjust the current and distance to see how the circular field's direction and strength change. |
| em-rc | view | view | Adjust resistance and capacitance to see how the charging curve and the time to reach 63% change. |
| optics-refraction | view | view | Adjust the incident angle and glass refractive index to see how the ray bends toward the normal. |
| waves-standing | view | view | Switch harmonics and play the motion to see where the string stays still and how fast it vibrates. |
| mechanics-projectile | view | view | Adjust the launch angle at 20 m/s and watch the trajectory and landing distance change. |
| em-definition | none | none | not_helpful |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

8 views: median 23 s, fastest 13 s, slowest 33 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| lever | HELPFUL | HELPFUL | Move the slider to see how pushing farther from the pivot shortens the effort arrow and reduces the force needed to balance the same 200 N load. |
| em-induction | HELPFUL | HELPFUL | Switching between pushing, holding, and pulling lets the reader see the current arrow reverse or disappear. |
| em-lorentz | HELPFUL | HELPFUL | The reader can change the electron's speed and the magnetic field strength to see the orbit resize and get the new radius in millimetres. |
| em-field-wire | HELPFUL | ESSENTIAL | The adjustable plot shows the circular field and lets the reader see how its direction and strength change with current and distance. |
| em-rc | HELPFUL | HELPFUL | Changing the resistance or capacitance redraws the charging curve and moves the τ marker, showing that the time to reach 63% changes but the voltage at that point stays the same. |
| optics-refraction | HELPFUL | HELPFUL | The reader can change the incident angle or glass refractive index and see the ray move as the entry angle and amount of bending are recalculated. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can switch among the first three harmonics and watch each string shape move while its nodes stay fixed, with the corresponding frequency shown in Hz. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider lets the reader try any launch angle from 0° to 90° and see how both the ball's path and landing distance change. |

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| steam-history |  | not found: Newcomen steam engine; not found: Watt separate condenser |
