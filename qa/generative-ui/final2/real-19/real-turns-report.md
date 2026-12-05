# Real turns: what the app attached then, and what it would attach now

19 real answers from 9 conversations, replayed with `gpt-6.2-sol` on 2026-11-30 23:36 UTC.

| | Then | Now |
|---|---:|---:|
| Answers that got a companion | 14 (74%) | 14 (74%) |
| ...an interactive view | 14 | 14 |
| ...photos | 0 | 0 |
| ...a gadget | 0 | 0 |
| Answers left as text | 5 | 5 |

Of the 14 views that would be shown now, a separate judge classed 13 as essential or helpful and 1 as redundant, decorative or confusing.
Of the 14 answers that had a view then, 2 are plain text now.

## Views that would be shown now

| Question | Purpose | In-app review | Judge | Judge's reason |
|---|---|---|---|---|
| can you make it so that the threshold is constant but i can change the wights, instead of changing the bias, | picture | ESSENTIAL | ESSENTIAL | The reader can change either weight independently while the threshold stays fixed at z = 1, and immediately see how the score and outputs change. |
| is this the margin? what is this dont get it | picture | HELPFUL | HELPFUL | You can move the cutoff and see which of the same three scores is closest and how its distance changes. |
| In the curse of dimensionality, why does a tiny box around a point need to cover almost the whole range of every feature once there are many features? I don't g | picture | HELPFUL | HELPFUL | The sliders let the reader change the number of features or the target share and see how much of the 0-to-1 range the box must cover along each feature. |
| So how does adding more features change the distance between the nearest and the farthest neighbour? I can't picture it. | picture | ESSENTIAL | ESSENTIAL | The slider lets the reader see the answer's 470- and 530-mismatch examples move toward 100% of the typical distance as features are added, even as their straight-line distances grow. |
| If I have 1,000 points and want 10 of them inside a box, how wide must the box be in 1, 10 and 100 dimensions? Help me picture it. | picture | ESSENTIAL | ESSENTIAL | The reader can switch between 1, 10, and 100 dimensions and see how much wider the shaded interval becomes on the same ruler while the box still covers 1% of the total volume. |
| Can you show me how the share of points within a fixed distance shrinks as I add dimensions? Picture it for me. | picture | ESSENTIAL | ESSENTIAL | The slider lets the reader add dimensions and see the share of points within the fixed 0.5 radius shrink on the chart. |
| What is a decision boundary in a perceptron? I don't get how a line can separate two classes. | picture | HELPFUL | HELPFUL | The reader can move the point or the cutoff and see exactly when the prediction switches, including why a point on the line counts as Class A. |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | picture | HELPFUL | HELPFUL | The slider lets the reader rotate the weight vector and see that the decision boundary stays at a right angle to it. |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | picture | HELPFUL | HELPFUL | The slider lets the reader rotate the weight vector and see the decision boundary rotate with it while the marked angle stays at 90°. |
| since we are in 3d, and the decision boundary is actually the decison plane, then the margin is the length of the smallest input vector where a = (x1,x2,b)? | figure | HELPFUL | HELPFUL | The plot lets the reader see that the perpendicular step to the decision line and the dashed step from the origin are two different segments. |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | picture | HELPFUL | HELPFUL | Moving the training point lets the reader see both steps change and check that /u · a/ gives the dashed distance, not the blue one. |
| what is the smallest distance from a point to a plane? | figure | HELPFUL | DECORATIVE | The fixed drawing shows the same right-angle and diagonal paths described in the floor example, but the reader can't move the point or try another path. |
| how to find the minimum distance between a pint and a plane | figure | HELPFUL | HELPFUL | The cross-section shows the worked example's perpendicular distance of 1 beside a longer, slanted path to another point on the plane. |
| explain what the hell is going in in here | figure | HELPFUL | HELPFUL | The plot lets the reader see how the two updates move in opposite directions perpendicular to u while both move forward along u, by 1/3 and 1. |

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
| how is this true? u is in 3space not 2space | view | text | withheld: not useful: decorative (second reader: The fixed plot shows an illustrative decision line, but it doesn't show how the slice u₃ = 1 sits inside 3D space.) |
| dont understand how they form a plane because we know that the input can only be four vectors, a plane needs the possibillity of every vector no? | text | text | withheld: not useful: decorative (second reader: The sliders move the decision boundary and update the four corner scores, but the top-down view doesn't show how scores at non-binary inputs fill out the blue plane.) |
| why is the weight vector (w1, w2) perpendicular to the perceptron's decision boundary? i dont get it. keep it short | view | view | picture |
| why is the weight vector perpendicular to the decision boundary? i dont get it, keep it short | view | view | picture |
| since we are in 3d, and the decision boundary is actually the decison plane, then the margin is the length of the smallest input vector where a = (x1,x2,b)? | view | view |  |
| i still dont udnerstand margin, especially what it is in 3 space, i cannot connect the formula to what you say it means | view | view | picture |
| what is the smallest distance from a point to a plane? | text | view |  |
| how to find the minimum distance between a pint and a plane | view | view |  |
| explain what the hell is going in in here | view | view |  |
