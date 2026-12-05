# Real turns: what the app attached then, and what it would attach now

19 real answers from 9 conversations, replayed with `gpt-6.2-sol` on 2026-11-30 19:20 UTC.

| | Then | Now |
|---|---:|---:|
| Answers that got a companion | 14 (74%) | 16 (84%) |
| ...an interactive view | 14 | 16 |
| ...photos | 0 | 0 |
| ...a gadget | 0 | 0 |
| Answers left as text | 5 | 3 |

Of the 16 views that would be shown now, a separate judge classed 16 as essential or helpful and 0 as redundant, decorative or confusing.
Of the 14 answers that had a view then, 2 are plain text now.

## Views that would be shown now

| Question | Purpose | In-app review | Judge | Judge's reason |
|---|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | picture | ESSENTIAL | ESSENTIAL | The reader can change either weight and see how the scores and outputs change while the threshold stays fixed at z = 1. |
| can you make one wher ei can also change the weight? but decioson plane stays z=0 | explore | HELPFUL | ESSENTIAL | The sliders let the reader change both weights and see how the score and outputs change while the decision threshold stays fixed at z = 0. |
| Now write 1200 words on how lithium-ion batteries differ | mechanism | HELPFUL | HELPFUL | Switching between charging and discharging lets the reader see both paths reverse, with lithium ions crossing the electrolyte and electrons taking the external circuit. |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many features? I don't g | picture | HELPFUL | HELPFUL | Moving the slider lets the reader see the box widen on two feature axes and find the exact percentage of each range needed to keep 10% of the points. |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | picture | ESSENTIAL | ESSENTIAL | The slider lets the reader see how the nearest and farthest distances bunch together relative to a reference as they add bits to the same neighbours. |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | picture | ESSENTIAL | ESSENTIAL | Switching between 1, 10, and 100 dimensions shows how the shaded interval grows from a sliver to nearly the whole ruler while the expected count stays at 10. |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | picture | ESSENTIAL | ESSENTIAL | The slider and chart let the reader see how the expected share within radius 0.5 shrinks as they add dimensions. |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | picture | HELPFUL | HELPFUL | The slider lets the reader move the cutoff and see exactly when the same three points switch predicted classes. |
| how does the curese of dimensionality relate to the perceptron? | figure | HELPFUL | HELPFUL | The plot uses the answer's own points to show that the two negative examples are 4 units apart along the boundary but only 2 units from it. |
| dont understand how they form a plane because we know that the input can only be four vectors, a plane needs the possibillity of every vector no? | picture | HELPFUL | HELPFUL | Rotating the view lets the reader see the four allowed inputs as dots on a continuous score plane that extends between and beyond them. |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | picture | HELPFUL | HELPFUL | The slider lets the reader rotate the weight vector and see that the decision boundary stays at a right angle to it. |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | picture | HELPFUL | HELPFUL | The slider lets the reader move d in either direction along the boundary and see that its projection onto w stays zero. |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | picture | HELPFUL | HELPFUL | Moving either point lets the reader see how the absolute dot product matches the length of the perpendicular step and how the shorter step sets the margin. |
| what is the smallest distance from a point to a plane? | figure | HELPFUL | HELPFUL | The plot lets the reader see why the 3-unit drop is shorter than a diagonal to another point on the floor. |
| how to find the minimum distance between a pint and a plane | figure | HELPFUL | HELPFUL | The cross-section uses the answer's example to show why the slanted path is longer than the perpendicular segment of length 1. |
| explain what the hell is going in in here | figure | HELPFUL | HELPFUL | The tip-to-tail plot shows how the two updates move in opposite directions perpendicular to u while both move forward along u. |

## Every turn

| Question | Then | Now | Why |
|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | view | view | picture |
| can you make one wher ei can also change the weight? but decioson plane stays z=0 | view | view | explore |
| is this the margin? what is this dont get it | text | text | withheld: not useful: confusing (second reader: The slider shows which point sets the margin at first, but once the point crosses zero it switches to a misclassification warning without explaining how that relates to the answer's closest-distance definition.) |
| Now write 1200 words on how lithium-ion batteries differ | text | view | mechanism |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many features? I don't g | view | view | picture |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | view | view | picture |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | view | view | picture |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | view | view | picture |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | view | view | picture |
| how does the curese of dimensionality relate to the perceptron? | text | view |  |
| how is this true? u is in 3space not 2space | view | text | withheld: not useful: confusing (second reader: The plot adds weights and points that the answer never gives, and its caption refers to an earlier zero-bias example the reader hasn't seen.) |
| dont understand how they form a plane because we know that the input can only be four vectors, a plane needs the possibillity of every vector no? | text | view | picture |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | view | view | picture |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | view | view | picture |
| since we are in 3d, and the decision boundary is actually the decison plane, then the margin is the length of the smallest input vector where a = (x1,x2,b)? | view | text | withheld: not useful: confusing (second reader: The plot distinguishes a point's distance from the origin from its perpendicular distance to the boundary, but introduces new training points and calls its zero-bias setup an "earlier" case that the answer never gave.) |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | view | view | picture |
| what is the smallest distance from a point to a plane? | text | view |  |
| how to find the minimum distance between a pint and a plane | view | view |  |
| explain what the hell is going in in here | view | view |  |
