"use client";

import { useStateField, type ComponentRenderProps } from "@openuidev/react-lang";
import { RotateCcw } from "lucide-react";
import { useId, useRef, useState } from "react";

interface SliderProps {
  value: unknown;
  min: number;
  max: number;
  step?: number;
  label?: string;
  unit?: string;
  marks?: { value: number; label: string }[];
}

/** The range and its editable readout share the same OpenUI binding. */
export function PrecisionSlider({ props, statementId }: ComponentRenderProps<SliderProps>) {
  const id = useId();
  const label = typeof props.label === "string" ? props.label.trim() : "";
  const field = useStateField(statementId || label || id, props.value);
  const min = Number.isFinite(props.min) ? props.min : 0;
  const max = Number.isFinite(props.max) && props.max > min ? props.max : min + 100;
  const step = props.step && props.step > 0 && Number.isFinite(props.step) ? props.step : 1;
  const raw = Number(field.value);
  const value = Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : min;
  const unit = typeof props.unit === "string" ? props.unit.trim() : "";
  const prefix = /^[$€£¥₹]/.test(unit);
  const format = (n: number) => prefix ? `${unit}${n}` : `${n} ${unit}`.trim();
  const marks = Array.isArray(props.marks)
    ? props.marks.filter(m => m && typeof m.label === "string" && Number.isFinite(m.value) && m.value >= min && m.value <= max)
    : [];
  const range = useRef<HTMLInputElement>(null);
  // OpenUI hydrates reactive values after the first render. Never capture
  // the temporary minimum as this control's reset value.
  const [start, setStart] = useState<number>();
  const [draft, setDraft] = useState<string | null>(null);
  if (start === undefined && field.value != null && Number.isFinite(raw)) setStart(value);
  const initial = start ?? value;
  const name = label || "Value";
  const reset = `Reset ${name} to ${format(initial)}`;
  // Use the browser's own step alignment, including negative minima and decimal steps.
  const commit = (next: number) => {
    setDraft(null);
    if (!range.current || !Number.isFinite(next)) return;
    range.current.valueAsNumber = next;
    field.setValue(range.current.valueAsNumber);
  };
  return (
    <div className="bb-slider">
      <div className="bb-slider-head">
        <label htmlFor={id}>{name}</label>
        <div className="bb-slider-tools">
          <button type="button" aria-label={reset} title={reset} disabled={value === initial}
            onClick={() => field.setValue(initial)}>
            <RotateCcw size={14} aria-hidden="true" />
          </button>
          <span className="bb-slider-value">
            {prefix && <span>{unit}</span>}
            <input type="number" aria-label={`${name} value${unit ? ` (${unit})` : ""}`} min={min} max={max} step={step}
              value={draft ?? value}
              style={{ width: `${Math.min(15, Math.max(4, String(draft ?? value).length + 1))}ch` }}
              onFocus={event => event.currentTarget.select()}
              onChange={event => setDraft(event.currentTarget.value)}
              onBlur={event => { if (draft !== null) commit(event.currentTarget.valueAsNumber); }}
              onKeyDown={event => {
                if (event.key !== "Escape" && event.key !== "Enter") return;
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") setDraft(null);
                else commit(event.currentTarget.valueAsNumber);
              }}
            />
            {!prefix && unit && <span>{unit}</span>}
          </span>
        </div>
      </div>
      <div className="bb-slider-track">
        <span aria-hidden="true">{min}</span>
        <input ref={range} id={id} type="range" min={min} max={max} step={step} value={value}
          aria-valuetext={format(value)} onChange={event => field.setValue(event.currentTarget.valueAsNumber)} />
        <span aria-hidden="true">{max}</span>
      </div>
      {marks.length > 0 && (
        <div className="bb-slider-marks">
          {marks.map((mark, i) => (
            <button type="button" key={i} aria-pressed={mark.value === value} onClick={() => commit(mark.value)}
              title={format(mark.value)}>{mark.label || format(mark.value)}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Native radio groups support arrow keys and a single tab stop even after wrapping. */
export function Segments({ props, statementId }: ComponentRenderProps<{
  value: unknown;
  options: (string | { label?: string; value?: string })[];
  block?: boolean;
}>) {
  const id = useId();
  const field = useStateField(statementId || id, props.value);
  const options = Array.isArray(props.options) ? props.options.flat() : [];
  return (
    <div role="radiogroup" className="bb-segments" data-block={props.block || undefined}>
      {options.map((option, index) => {
        const label = typeof option === "object" ? option?.label ?? option?.value : option;
        if (label == null) return null;
        const value = String(typeof option === "object" ? option.value ?? label : label);
        return (
          <label key={index}>
            <input type="radio" name={id} value={value} checked={value === String(field.value ?? "")}
              onChange={() => field.setValue(value)} />
            <span>{String(label)}</span>
          </label>
        );
      })}
    </div>
  );
}
