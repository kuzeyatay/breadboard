# Threshold crossing, spike emission and reset

A cell keeps a running voltage. Compare each sample with $V_{\text{th}}$ after adding the input for the current time step.

$$
V(t+1) = \beta V(t) + I(t)
$$

For this trace, set $V_{\text{th}} = 1.0$ and use a reset voltage of $V_{\text{reset}} = 0$. The cell emits a spike at the first sample that crosses the threshold.

$$
s(t) = \begin{cases} 1 & V(t) \geq V_{\text{th}} \\ 0 & V(t) < V_{\text{th}} \end{cases}
$$

![Voltage just before and after a spike](./assets/threshold-crossing.svg)

The symbol $V(t^+)$ denotes the voltage immediately after the event. With a hard reset, the update becomes

$$
V(t^+) = (1-s(t)) V(t) + s(t) V_{\text{reset}}
$$

## Reading the trace

The first sample has $0.96 < 1.0$. At the next sample, $1.03 \geq 1.0$, so $s(t) = 1$. The hard reset gives $V(t^+) = 0$. Continue from this value for the next update.
