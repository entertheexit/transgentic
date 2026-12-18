export interface PickerStep {
  action: 'click' | 'hover' | 'waitFor';
  selector: string;
  labelPrefix?: string;
  unlessVisible?: string;
  scope?: 'menu' | 'submenu';
}

export interface PickerInteractions {
  models?: PickerStep[];
  effort?: PickerStep[];
  effortOrder?: 'afterModel' | 'beforeAndAfterModel';
  ready?: 'expanded' | 'choices';
  stepTimeoutMs?: number;
  closeTimeoutMs?: number;
  hoverDelayMs?: number;
  reopenAttempts?: number;
  selectedSelector?: string;
  effortAttribute?: string;
}

const limits = {
  stepTimeoutMs: [100, 4000],
  closeTimeoutMs: [0, 2000],
  hoverDelayMs: [0, 1000],
  reopenAttempts: [0, 2],
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 512 && !value.includes('\0');
}

/** Reject malformed steps as a unit. Dropping a readiness check could redirect a later click. */
export function validatePickerInteractions(raw: unknown, errors: string[]): PickerInteractions | undefined {
  if (raw === undefined) return;
  const invalid = (key: string) => errors.push('Invalid modelSelection.interactions' + key);
  if (!record(raw)) {
    invalid('');
    return;
  }
  const start = errors.length;
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'models' || key === 'effort') {
      if (!Array.isArray(value) || value.length < 1 || value.length > 6) {
        invalid('.' + key);
        continue;
      }
      value.forEach((step, index) => {
        if (!record(step) || !['click', 'hover', 'waitFor'].some(action => step.action === action) ||
            !text(step.selector) || (step.labelPrefix !== undefined && !text(step.labelPrefix)) ||
            (step.unlessVisible !== undefined && !text(step.unlessVisible)) ||
            (step.scope !== undefined && step.scope !== 'menu' && step.scope !== 'submenu') ||
            Object.keys(step).some(field => !['action', 'selector', 'scope', 'labelPrefix', 'unlessVisible'].includes(field))) {
          invalid('.' + key + '[' + index + ']');
        }
      });
    } else if (Object.hasOwn(limits, key)) {
      const [min, max] = limits[key as keyof typeof limits];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) invalid('.' + key);
    } else if (key === 'effortOrder') {
      if (value !== 'afterModel' && value !== 'beforeAndAfterModel') invalid('.' + key);
    } else if (key === 'ready') {
      if (value !== 'choices' && value !== 'expanded') invalid('.' + key);
    } else if (key === 'selectedSelector') {
      if (!text(value)) invalid('.' + key);
    } else if (key === 'effortAttribute') {
      if (!text(value) || !/^(data|aria)-[a-z0-9-]+$/.test(value)) invalid('.' + key);
    } else {
      invalid('.' + key);
    }
  }
  if (errors.length === start) return raw as PickerInteractions;
}
