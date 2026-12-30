import type { Frame } from "../components/MotionProps";
declare const engine: {
  mount(canvas: HTMLCanvasElement, initial: Frame): { update(frame: Frame): void; dispose(): void };
};
export default engine;
