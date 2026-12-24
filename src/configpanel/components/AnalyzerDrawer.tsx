import type { ReactElement, ReactNode } from 'react';
import {
  DisclosurePanel,
  DisclosureTrigger,
  type UseDisclosureResult,
} from 'signalk-nearlcrews-ui/composites';
import styles from './analyzer.module.css';

// A drawer is a button-triggered inline disclosure rather than a heading
// section, so it rides on the shared `useDisclosure` + `DisclosureTrigger` +
// `DisclosurePanel`: the ids, aria-expanded, aria-controls, hidden, and the
// focus handoff (into the region on open, back to the toggle on close) all
// come from there, and the row calls `useDisclosure` directly. The toggle and
// the body are separate pieces so every toggle sits in the row's button
// cluster and every body sits below it.

interface ToggleProps {
  drawer: UseDisclosureResult;
  // "reports" or "prompt": the drawer's contents, named in the button text and
  // in the per-analyzer accessible name.
  noun: string;
  // The verb used while the drawer is closed ("View" or "Edit"); closing is
  // always "Hide".
  openVerb: string;
  analyzerTitle: string;
}

export function AnalyzerDrawerToggle({
  drawer,
  noun,
  openVerb,
  analyzerTitle,
}: ToggleProps): ReactElement {
  const verb = drawer.open ? 'Hide' : openVerb;
  return (
    <DisclosureTrigger disclosure={drawer} aria-label={`${verb} ${noun} for ${analyzerTitle}`}>
      {`${verb} ${noun}`}
    </DisclosureTrigger>
  );
}

interface BodyProps {
  drawer: UseDisclosureResult;
  // The region's own name. The toggle's label flips between its verbs, so the
  // region is not named after it.
  label: string;
  children: ReactNode;
}

// The body stays mounted while hidden so the toggle's aria-controls target
// always resolves, and mountStrategy="unmount" mounts its children only while
// open.
export function AnalyzerDrawerBody({ drawer, label, children }: BodyProps): ReactElement {
  return (
    <DisclosurePanel
      disclosure={drawer}
      aria-label={label}
      mountStrategy="unmount"
      className={styles.drawer}
    >
      {children}
    </DisclosurePanel>
  );
}
