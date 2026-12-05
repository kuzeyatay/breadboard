# Companion usefulness QA

Model `gpt-6.2-sol`, 11 turns, 2026-11-30 19:29 UTC.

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
| lever | view or none | view | Move the push point and watch how the force needed to lift the load changes. |
| em-induction | view | view | Move the magnet in and out of the coil and watch the current reverse when the motion reverses. |
| em-lorentz | view | view | Adjust speed and field strength to see how they change the electron's circular path. |
| em-field-wire | view | view | Adjust the current and distance to see how field direction and strength change around the wire. |
| em-rc | view | view | Adjust resistance and capacitance, then scrub time to see how quickly the voltage rises toward its final value. |
| optics-refraction | view | view | Adjust the incident angle and glass refractive index to see how the ray bends at the boundary. |
| waves-standing | view | view | Switch between harmonics and watch the string vibrate while its nodes stay fixed. |
| mechanics-projectile | view | view | Drag the launch angle at 20 m/s to see the ball's path and landing distance change. |
| em-definition | none | none | not_helpful |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

9 views: median 28 s, fastest 23 s, slowest 78 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| moon | HELPFUL | HELPFUL | Switching phases moves the Moon around Earth and shows how much of its sunlit half faces us at each position. |
| lever | HELPFUL | HELPFUL | The slider lets the reader move their hand closer to or farther from the pivot and see the required force change in both the readout and the arrow length. |
| em-induction | HELPFUL | HELPFUL | Switching between push, hold, and pull lets the reader see the current arrow reverse when the magnet changes direction and disappear when it stops. |
| em-lorentz | HELPFUL | HELPFUL | The reader can change the speed and magnetic field strength to see the circular path resize and its calculated radius update. |
| em-field-wire | HELPFUL | ESSENTIAL | The reader can see the circular field and change the current or distance to check the field strength and watch the arrows reverse when the current reverses. |
| em-rc | HELPFUL | HELPFUL | Readers can change the resistance, capacitance, or elapsed time and immediately see the resulting capacitor voltage and time constant for the same 5 V circuit. |
| optics-refraction | HELPFUL | HELPFUL | The reader can change the incident angle or the glass's refractive index and see how the ray and its refraction angle change. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can see the first three harmonics, move each through a vibration cycle to watch the loops move while the nodes stay fixed, and compare their frequencies. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider lets the reader try any launch angle from 0° to 90° and see how both the ball's path and landing distance change at 20 m/s. |

## Photos

0 of 0 subjects got a picture (n/a); 0 pictures came from the user's own Garden documents; the relevance check rejected 0 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
