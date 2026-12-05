# Real turns: what the app attached then, and what it would attach now

19 real answers from 9 conversations, replayed with `gpt-6-luna` on 2026-12-01 01:24 UTC.

| | Then | Now |
|---|---:|---:|
| Answers that got a companion | 14 (74%) | 6 (32%) |
| ...an interactive view | 14 | 6 |
| ...photos | 0 | 0 |
| ...a gadget | 0 | 0 |
| Answers left as text | 5 | 13 |

Of the 6 views that would be shown now, a separate judge classed 6 as essential or helpful and 0 as redundant, decorative or confusing.
Of the 14 answers that had a view then, 9 are plain text now.

## Views that would be shown now

| Question | Purpose | In-app review | Judge | Judge's reason |
|---|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | mechanism | ESSENTIAL | ESSENTIAL | The sliders let the reader change either weight while keeping the threshold at 1 and see how the decision boundary and all four outputs respond. |
| is this the margin? what is this dont get it | figure | HELPFUL | HELPFUL | The plot lets the reader see why −0.3 is the closest score to the zero cutoff and which segment represents the margin. |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | picture | ESSENTIAL | ESSENTIAL | The slider lets the reader see the illustrative near and far distances converge on a relative scale as features are added, while the readout shows the gap in distance units and as a percentage. |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | explore | ESSENTIAL | ESSENTIAL | The slider lets you see the shaded part of a ruler grow from 1% at 1 dimension to 95.5% at 100 dimensions while the expected count stays at 10. |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | picture | ESSENTIAL | ESSENTIAL | The bar lets the reader see the share within the same radius shrink from 100% in one dimension to about 0.25% in ten. |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | picture | HELPFUL | HELPFUL | The reader can move the same example point across the boundary and see exactly where the prediction switches from Class B to Class A. |

## Every turn

| Question | Then | Now | Why |
|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | view | view | mechanism |
| can you make one wher ei can also change the weight? but decioson plane stays z=0 | view | text | withheld: not useful: confusing (second reader: The sliders move a 2D boundary line, but the companion never shows the blue score plane tilting against the fixed gray plane at z = 0.) |
| is this the margin? what is this dont get it | text | view |  |
| Now write 1200 words on how lithium-ion batteries differ | text | text | not_helpful |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many features? I don't g | view | text | not_helpful |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | view | view | picture |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | view | view | explore |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | view | view | picture |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | view | view | picture |
| how does the curese of dimensionality relate to the perceptron? | text | text | not_helpful |
| how is this true? u is in 3space not 2space | view | text | not_helpful |
| dont understand how they form a plane because we know that the input can only be four vectors, a plane needs the possibillity of every vector no? | text | text | withheld: not useful: decorative (second reader: Rotating the sketch shows four labeled points, but it doesn't show how the score formula gives a height to an input between them, such as (0.5, 0.5).) |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | view | text | not_helpful |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | view | text | not_helpful |
| since we are in 3d, and the decision boundary is actually the decison plane, then the margin is the length of the smallest input vector where a = (x1,x2,b)? | view | text | not_helpful |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | view | text | withheld: not useful: confusing (second reader: The controls move the point and its computed projection but leave the drawn plane fixed, and the companion opens on a different plane without showing the blue step that the answer compares with the perpendicular distance.) |
| what is the smallest distance from a point to a plane? | text | text | withheld: not useful: confusing (second reader: The plot uses x and y axes, so it cannot show the 3-unit drop along z, and the line labeled "floor z = 0" has no points.) |
| how to find the minimum distance between a pint and a plane | view | text | withheld: not useful: decorative (second reader: The fixed cross-section shows a perpendicular segment of length 1, but it doesn't connect the drawing to the example's point coordinates or plane equation.) |
| explain what the hell is going in in here | view | text | not_helpful |
