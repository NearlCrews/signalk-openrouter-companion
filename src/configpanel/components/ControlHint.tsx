import type { ReactElement, ReactNode } from 'react';
import { useId } from 'react';
import { Text } from 'signalk-nearlcrews-ui';

export interface ControlHint {
  // Put on the control the hint describes, as `aria-describedby`.
  hintId: string;
  // Render near that control. It is a paragraph, so it sits outside the
  // control's own row rather than inside its label.
  hint: ReactElement;
}

// A line of prose that describes a control, wired to it by id.
//
// Two controls need one: the Fire button states what a run costs and, while
// the analyzer is disabled, why it is inert; and the Test button states that
// its call is billed outside the daily cap. Both stay visible even while
// enabled, unlike Button's disabledReason which shows only while blocked.
//
// The id, the paragraph, and its tone and size are one unit here so a fourth
// inert control cannot pair them differently. The shared UI ships no
// equivalent: `LabeledField`'s description belongs to a form control, and these
// are buttons.
export function useControlHint(text: ReactNode): ControlHint {
  const hintId = useId();
  return {
    hintId,
    hint: (
      <Text id={hintId} as="p" tone="muted" size="sm">
        {text}
      </Text>
    ),
  };
}
