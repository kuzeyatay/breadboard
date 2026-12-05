# Companion usefulness QA

Model `gpt-6.2-sol`, 57 turns, 2026-11-30 23:18 UTC.

## Gates

- PASS: Unwanted companions (turns that should get nothing) at most 10% (0 of 24)
- PASS: Missed companions (turns that should get one) at most 34% (1 of 22)
- FAIL: No shown view judged REDUNDANT, DECORATIVE or CONFUSING (2 of 22)
- PASS: Every shown picture loads (0 broken)
- PASS: No errors (0 of 57)

## Decision

| Turn | Want | Got | Why |
|---|---|---|---|
| real-29333008 | none | none | not_helpful |
| real-29333203 | none | none | not_helpful |
| real-29333499 | none | none | not_helpful |
| real-29333521 | none | none | not_helpful |
| real-29333535 | none | none | not_helpful |
| real-29333549 | none | none | not_helpful |
| real-29333719 | none | none | not_helpful |
| real-29333776 | view | view | Adjust the feature count to see how nearest and farthest distances change in absolute and relative terms. |
| real-29333778 | view or none | view | Adjust the dimension and box width to see how quickly the fraction of points inside changes. |
| real-29333780 | view | view | Change the dimension and watch the fraction of points inside the fixed-radius ball shrink. |
| real-29333782 | view or none | view | Move the line and watch points switch predicted classes as the line crosses them. |
| real-29333784 | view or none | none | not_helpful |
| real-29333831 | none or view | none | short_followup |
| real-29333847 | view | view | Change the dimension and see how quickly the fraction of points near the center shrinks. |
| real-29333851 | none | none | not_helpful |
| real-29333861 | none | none | not_helpful |
| real-29333885 | view or none | view | Rotate a 3D decision plane and move a point to see how the formula measures perpendicular distance. |
| real-29333887 | none | none | not_helpful |
| real-29333889 | none | none | not_helpful |
| real-29333891 | none | none | not_helpful |
| real-29333897 | none | none | picture_not_asked |
| real-29333912 | none or view | none | point-to-plane distance |
| real-29333921 | none | none | not_helpful |
| real-29333927 | none | none | not_helpful |
| essay | none | none | not_helpful |
| code | none | none | not_helpful |
| feelings | none | none | not_helpful |
| plan | none | none | not_helpful |
| fact | none or photos | none | not_helpful |
| compare | none or photos | none | not_helpful |
| mortgage | view | view | Adjust the interest rate and compare monthly payments and total interest over 30 years. |
| recipe | view or none | view | Set the guest count to recalculate all four ingredient amounts instantly. |
| quiz | view | view | Enter each capital and get feedback before moving to the next country. |
| chart | view | view | Trace world population since 1950 and compare growth across decades. |
| budapest | photos | photos | Fisherman's Bastion, Széchenyi Chain Bridge, Hungarian Parliament Building, Széchenyi Thermal Bath, Gellért Hill, Castle Hill |
| animal | photos | photos | capybara |
| food | photos | photos | Pastel de nata, Bacalhau à Brás, Bifana, caldo verde |
| tracker | gadget | gadget |  |
| mortgage-followup | none | none | recent_view |
| engine | view | view | Step through the four strokes and watch the piston move and each valve open or close. |
| steps-not-mechanism | none | none | not_helpful |
| heart | view | view | Step through one heartbeat to see where blood moves and which valves are open or closed at each stage. |
| relay | view | view | Toggle coil power and watch the armature move, opening one contact and closing the other. |
| moon | view | view | Move the Moon along its orbit and compare its sunlit half with what you see from Earth. |
| rectifier | view | **none** | Switch between AC half-cycles to trace the conducting diode pair and see why load current keeps the same direction. (built, then invalid: ) |
| lever | view or none | view | Move the push point and watch how the force needed to lift the load changes. |
| sourdough | none | none | not_helpful |
| steam-history | none or photos | none | Newcomen steam engine, Watt separate condenser |
| em-induction | view | view | Move the magnet in and out and watch the current reverse, then stop when the magnet stops. |
| em-lorentz | view | view | Adjust speed and field strength to see the orbit radius change while the magnetic force points inward. |
| em-field-wire | view | view | Adjust current and distance to see circular field lines, their direction, and how field strength falls with distance. |
| em-rc | view | view | Adjust resistance and capacitance to see how the charging curve changes and where one time constant falls. |
| optics-refraction | view | view | Adjust the incident angle and glass refractive index to see the ray and its bending angle change. |
| waves-standing | view | view | Switch between harmonics and watch where the string stays still and where it moves most. |
| mechanics-projectile | view | view | Adjust the launch angle at 20 m/s and watch how the ball's path and landing distance change. |
| em-definition | none | none | not_helpful |
| physics-derivation | none | none | not_helpful |

## How long a view takes to build and review

23 views: median 24 s, fastest 13 s, slowest 47 s (with three running at once). This is the wait after the answer, on top of a few seconds for the decision.

## Usefulness of the views that would be shown

| Turn | In-app review | Judge | Judge's reason |
|---|---|---|---|
| real-29333776 | ESSENTIAL | ESSENTIAL | The slider lets you see both example neighbours move farther away on a fixed scale as you add features, while the gap shrinks as a percentage of the nearer distance. |
| real-29333778 | ESSENTIAL | ESSENTIAL | The adjustable graph shows why the box must cover almost the entire range of each feature in 100 dimensions to keep about 10 of the 1,000 points. |
| real-29333780 | ESSENTIAL | ESSENTIAL | The slider lets the reader add dimensions and watch the bars shrink while the radius stays fixed at 0.5. |
| real-29333782 | HELPFUL | HELPFUL | Moving the cutoff shifts the line and recolors the answer's three points, so the reader can see exactly when each prediction changes. |
| real-29333847 | ESSENTIAL | CONFUSING | The slider shows how the middle two bins per feature make up a shrinking share of the space, but it doesn't show how much of that space the answer's 100 data points can cover. |
| real-29333885 | HELPFUL | HELPFUL | Moving the point or rotating the plane lets the reader see how the perpendicular step and the blue step change, while the live readout shows why the absolute dot product gives the dashed length. |
| mortgage | HELPFUL | HELPFUL | The slider lets the reader test rates between 3.4% and 4.4% and see how each rate changes the monthly payment and total interest compared with 3.9%. |
| recipe | HELPFUL | ESSENTIAL | The reader can enter their guest count and get all four scaled ingredient amounts, with the egg count rounded up when needed. |
| quiz | ESSENTIAL | ESSENTIAL | The reader can answer one question per Nordic country, get immediate feedback, and see a final score. |
| chart | ESSENTIAL | ESSENTIAL | The reader gets the requested chart of world population from 1950 to 2020 and can switch between total population, people added per decade, and percentage growth per decade. |
| engine | HELPFUL | HELPFUL | Switching strokes lets the reader see which way the piston moves, which valves open, and when the spark fires. |
| heart | HELPFUL | HELPFUL | Switching between diastole and systole lets the reader see which valves open and trace where blood flows in each phase. |
| relay | HELPFUL | HELPFUL | The reader can toggle the coil and see the armature move, bringing the two contacts together or pulling them apart. |
| moon | HELPFUL | HELPFUL | Switching phases lets the reader see how the Moon's position in orbit changes which part of its sunlit half is visible from Earth. |
| lever | HELPFUL | HELPFUL | The slider lets the reader move the push point and see how the required force changes while the 200 N load stays fixed. |
| em-induction | HELPFUL | CONFUSING | The magnet covers the current arrowhead in the &quot;Push in&quot; view, making it hard to see how the current reverses when you switch to &quot;Pull out.&quot; |
| em-lorentz | HELPFUL | HELPFUL | The reader can vary the electron's speed and the magnetic field strength to see how the orbit changes and get the corresponding radius in millimeters. |
| em-field-wire | HELPFUL | ESSENTIAL | The reader can see the circular field and its direction, then change the current or distance to see how the field strength at the probe changes. |
| em-rc | HELPFUL | HELPFUL | The sliders let the reader see how changing resistance or capacitance shifts the charging curve and the time it takes to reach 63% of the supply voltage. |
| optics-refraction | HELPFUL | HELPFUL | The reader can change the incident angle or the glass's refractive index and see the ray move as the refraction angle and amount of bending update. |
| waves-standing | HELPFUL | ESSENTIAL | The reader can switch between the first three harmonics to see where the string stays still, how its loops move, and how the frequency changes. |
| mechanics-projectile | HELPFUL | HELPFUL | The slider lets the reader try any launch angle from 0° to 90° and see how both the ball's path and landing distance change at 20 m/s. |

## Photos

10 of 14 subjects got a picture (71%); 0 pictures came from the user's own Garden documents; the relevance check rejected 1 found candidates. Look at them: `photos.html`.

| Turn | Shown (source) | Rejected or not found |
|---|---|---|
| real-29333912 |  | not found: point-to-plane distance |
| budapest | Fisherman's Bastion (wikipedia); Széchenyi Chain Bridge (wikipedia); Hungarian Parliament Building (wikipedia); Széchenyi Thermal Bath (web); Gellért Hill (wikipedia) | rejected: Castle Hill (web) |
| animal | capybara (wikipedia) |  |
| food | Pastel de nata (wikipedia); Bacalhau à Brás (wikipedia); Bifana (wikipedia); caldo verde (wikipedia) |  |
| steam-history |  | not found: Newcomen steam engine; not found: Watt separate condenser |

## Before: views that were really shown

44 views, judged with the same rubric: ESSENTIAL 1, HELPFUL 22, REDUNDANT 1, DECORATIVE 5, CONFUSING 15. 21 of 44 (48%) added nothing or confused. The shape check alone (no model) catches 3 of them.

| Question | Judge | Shape check | Judge's reason |
|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | CONFUSING |  | The sliders change the weights and keep the threshold at 1, but they move a 2D decision boundary rather than tilting the blue plane promised in the answer. |
| what is that dotted line? | HELPFUL |  | The sliders show how changing either weight moves the decision boundary in the input plane and changes which inputs give output 1. |
| can you make one wher ei can also change the weight? but decioson plane stays z=0 | CONFUSING |  | The sliders change a 2D line where the score is zero, but the companion doesn't show the tilting score plane or the fixed decision plane at z = 0. |
| in 3 space, like the previous examples | ESSENTIAL |  | The reader can tilt the score plane in 3D and compare each corner's predicted output with its OR or XOR target. |
| so its the line where two planes meet? | HELPFUL |  | The reader can change either weight and see how the boundary moves in the input plane, or see why it disappears when both weights are zero. |
| is that a hyperplane? | DECORATIVE |  | The fixed plot shows the 2D line the answer already describes, but it doesn't show how that line relates to the two planes in 3D. |
| is that a hyperplane? | HELPFUL |  | The sliders let the reader see how changing the weights moves or tilts the hyperplane in the 2D input space. |
| why and how does that work? | HELPFUL |  | The reader can change the weights or inputs and see how the decision boundary, selected point, score, and output respond. |
| im confused i dont get it | DECORATIVE |  | The toggle repeats the two error calculations and changes the color of the same point, but it never shows the line move. |
| so epoch is a unit? so its not in liek seconds or anything right? | HELPFUL | text_switcher | The reader can click Step at their own pace and see the example count rise with each click while the epoch count rises only after every fourth click. |
| explain this connection more deeply | HELPFUL |  | The sliders let readers change the OR model's bias and weights and see how the four residuals can stay nonzero even when all three correction totals cancel. |
| based on https://isl.stanford.edu/~widrow/papers/j2005thinkingabout.pd can you write me an essay about Widrow and Hoff’s motivation for inve | CONFUSING |  | The slider shows weights for a new example, but it doesn't say that the disturbance must be uncorrelated with both input readings for those weights to be optimal. |
| whats the deal with coorelation stuff? | HELPFUL |  | The reader can enter their own pairs of zero-centered readings and see how each new product changes the lag-1 autocorrelation estimate. |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many | HELPFUL |  | The reader can change the feature count or the share of data to keep and see how much of each feature's range the box must cover. |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | CONFUSING |  | The dots show how mismatch counts translate into distance, but the sliders keep the feature count fixed and let &quot;Near&quot; move farther away than &quot;Far.&quot; |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | CONFUSING |  | The shaded ruler correctly changes with dimension, but the percentage label is 100 times too large because the value is multiplied by 100 before percent formatting. |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | CONFUSING |  | The bar shrinks as you add dimensions, but the &quot;1,000 points&quot; label sits at the midpoint, where the scale should read 500. |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | HELPFUL |  | The reader can move a point across the line and see exactly where the perceptron switches from Class B to Class A. |
| How does the learning rate change how a perceptron's weights move each step? | CONFUSING |  | The slider calculates the right weight change, but the dot labeled &quot;new weight&quot; stays fixed while the arrow tip moves. |
| Plan my December 13 trip from Eindhoven to Budapest around the 17:40 flight. | REDUNDANT | text_switcher | The stop selector shows the same times and instructions already in the itinerary. |
| Use a small numeric example to show why adding an independent feature shrinks the nearby set. | CONFUSING |  | The sliders show when B drops out of the nearby set, but the bar labels make it look as if the added feature applies only to B. |
| what is curse of dimensionality here https://youtu.be/BbYV8UfMJSA?si=vIMFY0YN7DSF6LHR | CONFUSING |  | The chart uses the correct formula, but the cards multiply the side fraction by the number of dimensions, so at the default settings they predict 200 points instead of 10. |
| dont understand this bit, and the covers theorem | HELPFUL |  | The reader can switch labels on the same four points and see why a horizontal line separates the rows but the shared midpoint makes the diagonal split impossible. |
| explain this | CONFUSING | static_sketch | The sketch puts (-1,0) and (3,4) equally far from the vertical boundary, even though their scores are 1 and 3 units from zero, respectively. |
| how does it relate to the perceptron? keep it short | CONFUSING |  | The tilt slider rotates the line, but selecting 1D or 3D only changes the label on the same 2D drawing, so it doesn't show what adding a feature changes. |
| what is the curse of dimensionality? i dont get it, show me | CONFUSING |  | The sliders and chart show how the average changes, but the example card keeps showing a 4-by-4 grid even when the controls specify a different number of features or ranges. |
| why do we do that | DECORATIVE |  | The fixed sketch labels positive and negative scores but doesn't show how normalization changes their magnitudes while preserving their signs. |
| how is this true? u is in 3space not 2space | CONFUSING |  | The sliders keep the third coordinate at 1, but the dot moves horizontally and vertically instead of along the labeled x₁ and x₂ directions. |
| bro u is not x1,x2,1 are you dumb we just discussed that it was w1,w2,b where tehse are numbers tyhat satisfy convergence | DECORATIVE |  | The fixed sketch puts the line and weight vector side by side, but it doesn't show how \(w_1\), \(w_2\), and \(b\) determine the line. |
| so am i right | DECORATIVE |  | The sketch marks the four pairs but doesn't show their score heights, and the generic perceptron image isn't tied to the visualizer's formula. |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | HELPFUL |  | The sliders let the reader see the weight vector and boundary turn together as the weights change, while changing the bias shifts the boundary without turning it. |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | HELPFUL |  | You can change the weights and see the vector and boundary rotate together while staying perpendicular, or change the bias to slide the boundary without turning it. |
| and what does the bias b change? one or two sentences | HELPFUL |  | The slider lets the reader change the bias and watch the boundary slide while its slope stays fixed. |
| since we are in 3d, and the decision boundary is actually the decison plane, then the margin is the length of the smallest input vector wher | HELPFUL |  | The reader can move the training point or change the decision line and see how the shortest perpendicular step and its length change. |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | HELPFUL |  | Moving the training point in the cross-section shows why the perpendicular step to the plane is shorter than the step that stays in the input slice. |
| can you tell me the margin for w1=1, w2=1 and b=-0.5 | HELPFUL |  | The reader can change the weights and bias to see how the four inputs' 3D distances and minimum margin change, while the plot shows the decision boundary in the 2D slice. |
| how | HELPFUL |  | The slider lets the reader try positive, negative, and zero starting scores and see how each changes the direction and length of the step to the plane. |
| so what does that number tell us | HELPFUL |  | Moving the slider lets the reader see how changing the score moves the point across the boundary and changes its distance from zero. |
| what about wrining this in the cos formula of the dot product would that help me understand? | CONFUSING |  | The sliders show how the perpendicular component changes, but at \(a=0\) the companion reports \(\cos\theta=0\) even though the angle is undefined. |
| is this the same as u dot a where u is the unit vector of v ? | HELPFUL |  | The reader can change the point's coordinates, see which side of the plotted line it falls on, and get the signed and shortest distances to the plane. |
| how to find the minimum distance between a pint and a plane | HELPFUL |  | The reader can enter their own point, get its distance to the example plane, and see which side of the plane it lies on. |
| explain what the hell is going in in here | HELPFUL |  | The reader can change the learning rate, margin, or mistake count and see how each affects the guaranteed minimum progress along \(u\). |
| okay so? what do i do with that value? what does that value tell me? | HELPFUL |  | Changing the learning rate lets the reader see how far the first OR update moves the weights along \(u\). |
| explain and derive the perceptron convergence theorem, with proof | CONFUSING |  | The sliders calculate the bound, but they also let the margin exceed the maximum input length and display zero updates for a setting no nonempty dataset can satisfy. |
