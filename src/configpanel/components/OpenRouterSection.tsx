import type { ReactElement, RefObject } from 'react';
import { memo, useId } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  LabeledField,
  NumberField,
  Select,
  Stack,
  splitLabeledFieldControlProps,
  TextInput,
} from 'signalk-nearlcrews-ui';
import { SecretInput } from 'signalk-nearlcrews-ui/forms';
import { DEFAULT_MAX_CALLS_PER_DAY, MAX_CALLS_PER_DAY_CEILING } from '../../callBudget.js';
import type { ModelOption, ModelsState, PanelConfig } from '../types.js';
import { MODELS_ERROR } from '../utils.js';

type OpenRouterConfig = NonNullable<PanelConfig['openrouter']>;

interface Props {
  // The OpenRouter slice alone, so an edit elsewhere in the panel leaves this
  // memoized section, and the model datalist it renders, untouched.
  openrouter: PanelConfig['openrouter'];
  setOpenRouter: (openrouter: OpenRouterConfig) => void;
  models: ModelOption[];
  modelsState: ModelsState;
  loadModels: () => Promise<void>;
  apiKeyRef: RefObject<HTMLInputElement | null>;
  // True once a save attempt was blocked here, which is the only moment the
  // field is genuinely in error: a pristine first-run panel must not accuse
  // the operator of an empty field they have not reached yet.
  submitted: boolean;
}

export const OpenRouterSection = memo(function OpenRouterSection({
  openrouter,
  setOpenRouter,
  models,
  modelsState,
  loadModels,
  apiKeyRef,
  submitted,
}: Props): ReactElement {
  const openRouter: OpenRouterConfig = openrouter ?? {};
  const set = (patch: Partial<OpenRouterConfig>): void =>
    setOpenRouter({ ...openRouter, ...patch });
  const noApiKey = !openRouter.localOnly && !openRouter.apiKey?.trim();
  // Two panels mounted in one document must not share a datalist id.
  const modelListId = useId();
  const modelHint =
    modelsState === 'loading'
      ? 'Loading available models…'
      : modelsState === 'ready'
        ? `${models.length} models available`
        : 'OpenRouter model slug';

  return (
    <Stack gap={3}>
      <Checkbox
        label="Local mode (battery alerts and previews only)"
        checked={Boolean(openRouter.localOnly)}
        onChange={(event) => set({ localOnly: event.target.checked })}
      />
      <small>
        Save to pause OpenRouter calls. Configured history reads continue. Turn off local mode and
        save to resume reports.
      </small>
      <LabeledField
        label="API key"
        description="Required to call the LLM. The value remains in Signal K plugin configuration."
        error={submitted && noApiKey ? 'Enter an OpenRouter API key.' : undefined}
        layout="inline"
        required={!openRouter.localOnly}
      >
        {(controlContract) => (
          <SecretInput
            {...splitLabeledFieldControlProps(controlContract).controlProps}
            ref={apiKeyRef}
            value={openRouter.apiKey ?? ''}
            onChange={(event) => set({ apiKey: event.target.value })}
          />
        )}
      </LabeledField>

      <LabeledField label="Model" description={modelHint} layout="inline">
        <TextInput
          list={modelListId}
          spellCheck={false}
          value={openRouter.model ?? ''}
          placeholder="provider/model-name"
          onFocus={() => {
            if (!openRouter.localOnly) void loadModels();
          }}
          onChange={(event) => set({ model: event.target.value })}
        />
      </LabeledField>
      <datalist id={modelListId}>
        {models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.name ?? model.id}
          </option>
        ))}
      </datalist>

      {/* The banner below appears with its text, so useOpenRouterModels
       * announces the same words through the shell's own region: a region
       * created together with its message is not announced reliably. */}
      {!openRouter.localOnly && modelsState === 'error' ? (
        <Banner
          tone="danger"
          actions={
            <Button size="compact" onClick={() => void loadModels()}>
              Retry
            </Button>
          }
        >
          {MODELS_ERROR}
        </Banner>
      ) : null}

      <NumberField
        label="Maximum calls per day"
        description={`UTC daily cap on analyzer OpenRouter calls, from 1 to ${MAX_CALLS_PER_DAY_CEILING}. The Test button is exempt.`}
        layout="inline"
        // Clamp mode with an empty field allowed: a cleared field means "use the
        // plugin default", anything unparsable or outside the range commits the
        // nearest bound, and fractions truncate. Both bounds match the runtime
        // clamp, so the panel cannot save a number the plugin would rewrite.
        allowEmpty
        integer
        min={1}
        max={MAX_CALLS_PER_DAY_CEILING}
        fallback={1}
        inputProps={{ placeholder: String(DEFAULT_MAX_CALLS_PER_DAY) }}
        value={openRouter.maxCallsPerDay}
        onValueChange={(value) => set({ maxCallsPerDay: value })}
      />

      <LabeledField
        label="Provider data"
        description="Deny routes only to providers that do not retain request data."
        layout="inline"
      >
        <Select
          value={openRouter.provider?.dataCollection ?? 'allow'}
          onChange={(event) =>
            set({
              provider: {
                ...openRouter.provider,
                dataCollection: event.target.value as 'allow' | 'deny',
              },
            })
          }
        >
          <option value="allow">Allow (default)</option>
          <option value="deny">Deny (privacy)</option>
        </Select>
      </LabeledField>
    </Stack>
  );
});
