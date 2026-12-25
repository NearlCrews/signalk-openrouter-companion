import { type ReactElement, useState } from 'react';
import {
  Banner,
  Button,
  Card,
  Cluster,
  LabeledField,
  Stack,
  StatusIndicator,
  Textarea,
  usePanelAnnouncer,
} from 'signalk-nearlcrews-ui';
import { errText, fetchJson } from '../api.js';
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
        <RequestPreview id={analyzerId} />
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

function RequestPreview({ id }: { id: string }): ReactElement {
  const announce = usePanelAnnouncer();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ notice: string; body?: string }>();
  async function preview(): Promise<void> {
    setPending(true);
    setResult(undefined);
    const reply = await fetchJson<{ body: Record<string, unknown> | null; example: boolean }>(
      `/analyzers/${id}/preview`,
      { method: 'POST', cache: 'no-store' },
    );
    setPending(false);
    if (!reply.ok || !reply.body?.body) {
      const notice = reply.ok
        ? 'No input available. A manual run would send nothing.'
        : errText(reply);
      announce(notice);
      setResult({ notice });
      return;
    }
    announce('Request preview ready.');
    const { body, example } = reply.body;
    const provider = (body.provider ?? {}) as Record<string, unknown>;
    const inherited = ['sort', 'max_price', 'allow_fallbacks', 'data_collection', 'zdr'].filter(
      (k) => !(k in provider),
    );
    const note = example ? 'Synthetic crossing.' : 'Manual snapshot. Event inputs can differ.';
    setResult({
      notice: `${note} Explicit rules appear under provider. Account or service defaults apply to ${inherited.join(', ') || 'no other routing fields'}.`,
      body: JSON.stringify(body, null, 2),
    });
  }
  return (
    <Stack gap={2}>
      <Cluster>
        <Button loading={pending} loadingLabel="Preparing preview" onClick={() => void preview()}>
          Preview saved request
        </Button>
      </Cluster>
      <small>
        Uses saved settings only. May read configured history. No OpenRouter call or charge. The
        preview may contain private vessel data.
      </small>
      {result ? <small>{result.notice}</small> : null}
      {result?.body ? (
        <LabeledField label="Request body">
          <Textarea readOnly monospace spellCheck={false} minRows={8} value={result.body} />
        </LabeledField>
      ) : null}
    </Stack>
  );
}
