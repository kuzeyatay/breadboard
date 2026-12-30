import type { BroskiGesture, BroskiStage } from "../lib/motion-stage";
export interface Frame {
  dark: boolean;
  stage: BroskiStage;
  broski: boolean;
  calm: boolean;
  reaction?: BroskiGesture;
  typing?: BroskiGesture;
  tap?: number;
}
export interface MotionProps {
  frame: Frame;
  onPaint: () => void;
}
