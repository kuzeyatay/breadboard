# Companion usefulness QA

Model `gpt-6.2-sol`, 10 turns, 2026-11-30 23:32 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 2)
- PASS: Missed companions (turns that should get one) at most 34% (0 of 7)
- PASS: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (0 of 8)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 10)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| steam-history | none or photos | **view** | Step through Newcomen's engine and Watt's design to see where steam condenses and how the piston moves. |
| em-induction | view | view | Move the magnet in and out to see how changing magnetic flux reverses the induced current. |
| em-lorentz | view | view | Adjust the electron's speed and magnetic field strength to see how its circular path changes. |
| em-field-wire | view | view | Move a probe around the wire and vary the current to see how field direction and strength change. |
| em-rc | view | view | Adjust resistance and capacitance to see the charging curve change and find the voltage after one time constant. |
| optics-refraction | view | view | Adjust the incident angle and glass index to see how the refracted ray moves. |
| waves-standing | view | view | Switch harmonics and animate the string to see where it moves and where it stays still. |
| mechanics-projectile | view | view | Drag the launch angle to compare flight paths and see how the landing distance changes at 20 m/s. |
| em-definition | none | none | not_helpful |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

8 views: median 23 s, fastest 14 s, slowest 31 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| steam-history | HELPFUL | HELPFUL | Switching between piston strokes lets the reader see where steam condenses in Newcomen's engine and how Watt moved condensation into a separate chamber. |
| em-induction | HELPFUL | HELPFUL | Switching between pushing, holding, and pulling lets the reader see the magnet's direction of motion and how the coil's current reverses or stops. |
| em-lorentz | HELPFUL | HELPFUL | The sliders let the reader vary the electron's speed and magnetic field strength independently and see the resulting circular path and calculated radius. |
| em-field-wire | HELPFUL | ESSENTIAL | The reader can see the circular field and move a probe to measure its strength at different distances or watch its direction flip when the current reverses. |
| em-rc | HELPFUL | HELPFUL | The sliders let the reader see how changing resistance or capacitance shifts the charging curve and the time it takes to reach 63% of the supply voltage. |
| optics-refraction | HELPFUL | HELPFUL | The reader can change the incident angle or the glass's refractive index and see the ray and its refraction angle update. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can switch between the first three harmonics and watch the string move while its nodes stay fixed, with the wavelength and frequency shown for each mode. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider lets the reader see how the flight path and landing distance change with angle, including why a 60° throw goes higher than a 30° throw but lands just as far away. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
