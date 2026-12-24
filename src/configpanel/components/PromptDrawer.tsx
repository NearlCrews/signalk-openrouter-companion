import type { ReactElement } from 'react';
import {
  Banner,
  Button,
  Card,
  Cluster,
  LabeledField,
  Stack,
  StatusIndicator,
  Textarea,
} from 'signalk-nearlcrews-ui';
import type { AnalyzerUiState } from '../types.js';
import { isPromptOverride } from '../utils.js';

interface Props {
  analyzerId: string;
  ui: AnalyzerUiState;
  value: string;
  onChange: (id: string, value: string) => void;
  onReset: (id: string) => void;
  onClose: () => void;
}

export function PromptDrawer({
  analyzerId,
  ui,
  value,
  onChange,
  onReset,
  onClose,
}: Props): ReactElement {
  // The panel announces this drawer's load and failure through the shell's own
  // region, so nothing here is a live region: every element below mounts
  // together with the text it carries.
  if (!ui.promptLoaded) {
    return (
      <Card>
        <StatusIndicator tone="info">Loading prompt…</StatusIndicator>
      </Card>
    );
  }

  if (ui.promptError) {
    return (
      <Card>
        <Stack gap={3}>
          <Banner tone="danger">Failed to load prompt: {ui.promptError}</Banner>
          <Cluster justify="end">
            <Button onClick={onClose}>Close</Button>
          </Cluster>
        </Stack>
      </Card>
    );
  }

  const isOverride = isPromptOverride(value, ui.promptDefault);
  return (
    <Card>
      <Stack gap={3}>
        <LabeledField
          label="System prompt"
          description={`The prompt the LLM receives. Save the panel to apply changes. ${
            isOverride ? 'A custom override is active.' : 'The built-in default is active.'
          }`}
        >
          <Textarea
            monospace
            minRows={8}
            spellCheck={false}
            value={value}
            onChange={(event) => onChange(analyzerId, event.target.value)}
          />
        </LabeledField>
        <Cluster gap={2} justify="end" align="start">
          <Button
            // aria-disabled rather than disabled: the control keeps focus, so
            // the visible reason reaches keyboard and touch users alike.
            ariaDisabled={!isOverride}
            disabledReason="This analyzer is already using the built-in default, so there is nothing to reset."
            disabledReasonVisibility="visible"
            onClick={() => onReset(analyzerId)}
          >
            Reset to default
          </Button>
          <Button onClick={onClose}>Close</Button>
        </Cluster>
      </Stack>
    </Card>
  );
}
