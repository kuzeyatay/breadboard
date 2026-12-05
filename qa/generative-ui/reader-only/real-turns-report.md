# Real turns: what the app attached then, and what it would attach now

19 real answers from 9 conversations, replayed with `gpt-6.2-sol` on 2026-11-30 20:34 UTC.

| | Then | Now |
|---|---:|---:|
| Answers that got a companion | 14 (74%) | 12 (63%) |
| ...an interactive view | 14 | 12 |
| ...photos | 0 | 0 |
| ...a gadget | 0 | 0 |
| Answers left as text | 5 | 7 |

Of the 12 views that would be shown now, a separate judge classed 12 as essential or helpful and 0 as redundant, decorative or confusing.
Of the 14 answers that had a view then, 4 are plain text now.

## Views that would be shown now

| Question | Purpose | In-app review | Judge | Judge's reason |
|---|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | picture | ESSENTIAL | ESSENTIAL | The reader can change either weight independently and see how the four input scores and outputs change while the threshold stays fixed at z = 1. |
| is this the margin? what is this dont get it | picture | HELPFUL | HELPFUL | You can move the three scores from the answer and see which one is closest to zero and how its distance sets the margin. |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many features? I don't g | picture | HELPFUL | HELPFUL | Moving the slider shows how much of each feature's range the box must cover to keep 10% of the data as the number of features changes. |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | picture | ESSENTIAL | ESSENTIAL | The slider lets the reader see how the illustrative nearest and farthest distances can rise in absolute terms while drawing closer together relative to the typical distance. |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | picture | ESSENTIAL | ESSENTIAL | Switching between 1, 10, and 100 dimensions lets the reader see how much wider the shaded part of each ruler must get to keep the expected count at 10. |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | picture | ESSENTIAL | ESSENTIAL | The slider lets the reader add dimensions and see the share within the fixed radius of 0.5 shrink on the graph, with the expected count out of 1,000 updating as they go. |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | picture | HELPFUL | HELPFUL | The reader can slide or tilt the line and watch the same three points change predicted class as the boundary moves past them. |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | picture | HELPFUL | HELPFUL | The slider lets the reader rotate the weight vector and see that it stays perpendicular to the decision boundary. |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | picture | HELPFUL | HELPFUL | Moving the training point shows how the absolute score tracks the dashed distance rather than the blue distance, and adding a second point shows why the margin takes the smaller dashed distance. |
| what is the smallest distance from a point to a plane? | figure | HELPFUL | HELPFUL | The plot lets the reader see why the 3-unit perpendicular path is shorter than a diagonal path to another point on the floor. |
| how to find the minimum distance between a pint and a plane | figure | HELPFUL | HELPFUL | The cross-section shows the worked example's distance of 1 as the perpendicular leg of a right triangle, with the longer path to Q as the hypotenuse. |
| explain what the hell is going in in here | figure | HELPFUL | HELPFUL | The plot shows where both OR updates land and how their projections onto the u-axis give gains of 1/3 and then 1. |

## Every turn

| Question | Then | Now | Why |
|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | view | view | picture |
| can you make one wher ei can also change the weight? but decioson plane stays z=0 | view | text | picture_not_asked |
| is this the margin? what is this dont get it | text | view | picture |
| Now write 1200 words on how lithium-ion batteries differ | text | text | writing_task |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many features? I don't g | view | view | picture |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | view | view | picture |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | view | view | picture |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | view | view | picture |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | view | view | picture |
| how does the curese of dimensionality relate to the perceptron? | text | text | not_helpful |
| how is this true? u is in 3space not 2space | view | text | withheld: not useful: decorative (second reader: The fixed plot shows a decision line in the x₁–x₂ plane, but it doesn't show how fixing u₃ = 1 gives a two-dimensional slice of three-dimensional space.) |
| dont understand how they form a plane because we know that the input can only be four vectors, a plane needs the possibillity of every vector no? | text | text | withheld: not useful: decorative (second reader: The slider moves the zero-score line and updates the four corner scores, but it doesn't show how scores at non-corner inputs fill out the blue plane.) |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | view | view | picture |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | view | text | withheld: not useful: confusing (second reader: The sliders show that moving along the boundary leaves the score unchanged, but the plot labels an added projection instead of showing the step \(d\) and its zero dot product with \(w\).) |
| since we are in 3d, and the decision boundary is actually the decison plane, then the margin is the length of the smallest input vector where a = (x1,x2,b)? | view | text | withheld: not useful: confusing (second reader: The sketch shows the right two distances, but it introduces a specific boundary, training point, and margin symbol γ that the answer never uses.) |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | view | view | picture |
| what is the smallest distance from a point to a plane? | text | view |  |
| how to find the minimum distance between a pint and a plane | view | view |  |
| explain what the hell is going in in here | view | view |  |
