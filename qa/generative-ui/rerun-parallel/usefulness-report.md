# Companion usefulness QA

Model `gpt-6.2-sol`, 11 turns, 2026-11-30 19:40 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 2)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 8)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 9)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 11)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| moon | view | view | Move the Moon around Earth and compare its sunlit half with what you see from Earth. |
| lever | view or none | view | Move the push point and load to see how their distances from the pivot change the force needed. |
| em-induction | view | view | Slide the magnet through the coil and watch the current reverse when you switch from pushing to pulling. |
| em-lorentz | view | view | Adjust the electron's speed and magnetic field strength to see how its circular path changes. |
| em-field-wire | view | view | Adjust current and distance to see how the circular field's direction and strength change. |
| em-rc | view | view | Adjust resistance and capacitance, then watch the voltage rise and mark where it reaches 63% of its final value. |
| optics-refraction | view | view | Adjust the incident angle and glass refractive index to see the refracted ray move relative to the normal. |
| waves-standing | view | view | Switch harmonics and animate the string to see where it stays still and where it moves. |
| mechanics-projectile | view | view | Adjust the launch angle at 20 m/s and compare the ball's path and landing distance. |
| em-definition | none | none | not_helpful |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

9 views: median 36 s, fastest 22 s, slowest 73 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| moon | HELPFUL | HELPFUL | The reader can switch between the four phases and see how the Moon's position in orbit changes which part of its lit half is visible from Earth. |
| lever | HELPFUL | HELPFUL | The reader can change either arm length and see where the forces act and how much push is needed to balance the 200 N load. |
| em-induction | HELPFUL | HELPFUL | Switching between push, hold, and pull shows the current arrow reverse when the magnet changes direction and disappear when it stops. |
| em-lorentz | HELPFUL | HELPFUL | The sliders let the reader change the electron's speed and the magnetic field strength and see the orbit and its calculated radius update. |
| em-field-wire | HELPFUL | ESSENTIAL | The reader can see the circular field and its direction, then change the current or distance to see how the field strength responds. |
| em-rc | HELPFUL | HELPFUL | The reader can change resistance, capacitance, and elapsed time to see the voltage gauge update, then jump to one time constant to see the capacitor reach about 63% of the supply voltage. |
| optics-refraction | HELPFUL | HELPFUL | The reader can change the incident angle or the glass's refractive index and see the ray move and the refraction angle update. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can see each of the first three harmonics, watch the string move while its nodes stay fixed, and compare the frequencies of 220, 440, and 660 Hz. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider lets the reader try any whole-degree launch angle from 0° to 90° and see how both the ball's path and its landing distance change. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
