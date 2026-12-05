# Companion usefulness QA

Model `gpt-6-luna`, 12 turns, 2026-12-01 05:37 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 3)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 7)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 8)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 12)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| lever | view or none | view | Move the push point and see how the force needed to lift the load changes. |
| sourdough | none | none | not_helpful |
| steam-history | none or photos | none | Newcomen steam engine, Watt separate condenser |
| em-induction | view | view | Move the magnet in and out of the coil and watch the induced current reverse direction. |
| em-lorentz | view | view | Adjust the electron's speed and magnetic field strength to see how its circular path changes. |
| em-field-wire | view | view | Move a probe toward or away from the wire to see how field strength changes along circular field lines. |
| em-rc | view | view | Adjust resistance and capacitance to see how they stretch the charging curve and move the 63% point. |
| optics-refraction | view | view | Adjust the incident angle and glass refractive index to see how the ray bends toward the normal. |
| waves-standing | view | view | Switch harmonics and watch the string vibrate while its nodes stay fixed and the frequency changes. |
| mechanics-projectile | view | view | Adjust the launch angle at 20 m/s and see how the trajectory and landing distance change. |
| em-definition | none | none | not_helpful |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

8 views: median 19 s, fastest 15 s, slowest 30 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| lever | HELPFUL | HELPFUL | Moving the slider shifts your hand along the lever and shows how the force needed to balance the same 200 N load changes. |
| em-induction | HELPFUL | HELPFUL | Switching between pushing, holding, and pulling lets the reader see which way the current circulates from the magnet's side and which pole the coil presents. |
| em-lorentz | HELPFUL | HELPFUL | The reader can change the electron's speed and the magnetic field strength to see how the orbit and its calculated radius change. |
| em-field-wire | HELPFUL | ESSENTIAL | The reader can see the circular field line and move the probe to watch the tangent arrow shrink as the field gets weaker farther from the wire. |
| em-rc | HELPFUL | HELPFUL | The sliders let the reader see how changing resistance or capacitance shifts the time it takes to reach 63% of the supply voltage. |
| optics-refraction | HELPFUL | HELPFUL | The sliders let the reader change the incident angle and the glass's refractive index, watch the rays move, and see the resulting bend, about 16.9° at the default settings. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can switch between the first three harmonics to see where the string stays fixed, how the loops move in opposite directions, and how the frequency changes. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider lets the reader try any launch angle from 0° to 90° at 20 m/s and see how both the ball's path and landing distance change. |

## Photos

0 of 2 subjects got a picture (0%); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| steam-history |  | not found: Newcomen steam engine; not found: Watt separate condenser |
