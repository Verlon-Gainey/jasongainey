import { ReactNode } from 'react';

export type WizardStepKey = 'selection' | 'datetime' | 'buyer' | 'riders' | 'cart' | 'checkout';

export const WIZARD_STEPS: { key: WizardStepKey; label: string }[] = [
  { key: 'selection', label: 'Choose a Service' },
  { key: 'datetime', label: 'Select Date/Time' },
  { key: 'buyer', label: 'Your Information' },
  { key: 'riders', label: 'Rider Info' },
  { key: 'cart', label: 'Add to Cart' },
  { key: 'checkout', label: 'Checkout' },
];

const UNSCHEDULED_SKIPS: WizardStepKey[] = ['datetime', 'buyer', 'riders'];

// The step-by-step frame around Buy Now: its four steps, Cart and Checkout,
// with Confirmation as the finished state (current="done"). A service that
// isn't scheduled (a Custom Painted Helmet) skips Date/Time, Your Information
// and Rider Info — its buyer is whoever fills in Checkout's billing details:
// pass scheduled={false} and those steps aren't shown.
//
// From tablet width up, a step bar on the left lists every step: finished
// steps are ticked and can be clicked to go back and change them (the page
// decides how — onStepClick), the current step is highlighted, and later
// steps stay locked until reached. On phones a compact "Step N of M" header
// with a progress bar sits above the form instead.
export default function BookingWizard({
  current,
  onStepClick,
  scheduled = true,
  children,
}: {
  current: WizardStepKey | 'done';
  onStepClick?: (step: WizardStepKey) => void;
  scheduled?: boolean;
  children: ReactNode;
}) {
  const steps = scheduled ? WIZARD_STEPS : WIZARD_STEPS.filter((s) => !UNSCHEDULED_SKIPS.includes(s.key));
  const done = current === 'done';
  const currentIndex = done ? steps.length : steps.findIndex((s) => s.key === current);
  const stepsFinished = done ? steps.length : currentIndex + 1;
  const percent = Math.round((stepsFinished / steps.length) * 100);

  return (
    <div className="max-w-6xl mx-auto px-6 py-10 md:py-12">
      <div className="md:grid md:grid-cols-[15rem_minmax(0,1fr)] md:gap-10 md:items-start">
        <div className="md:hidden mb-6">
          <p className="text-sm text-brand-cream-muted">
            {done ? (
              <span className="text-white font-medium">Order complete</span>
            ) : (
              <>
                Step {currentIndex + 1} of {steps.length} ·{' '}
                <span className="text-white font-medium">{steps[currentIndex].label}</span>
              </>
            )}
          </p>
          <div
            className="mt-2 h-1.5 rounded-full bg-white/15 overflow-hidden"
            role="progressbar"
            aria-label="Progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div className="h-full bg-brand-gold transition-all" style={{ width: `${percent}%` }} />
          </div>
        </div>

        <nav aria-label="Buy Now steps" className="hidden md:block md:sticky md:top-6">
          <p className="font-display font-extrabold text-brand-gold text-lg mb-3 px-2">Buy Now</p>
          <ol className="grid gap-1">
            {steps.map((step, index) => {
              const finished = index < currentIndex;
              const active = index === currentIndex;
              const marker = (
                <span
                  aria-hidden="true"
                  className={`shrink-0 w-8 h-8 rounded-full border-2 flex items-center justify-center text-sm font-display font-extrabold ${
                    finished
                      ? 'bg-brand-gold border-brand-gold text-brand-black'
                      : active
                        ? 'border-brand-gold text-brand-gold'
                        : 'border-white/25 text-white/40'
                  }`}
                >
                  {finished ? '✓' : index + 1}
                </span>
              );
              const status = <span className="sr-only">{finished ? ' (completed)' : active ? ' (current step)' : ' (not started)'}</span>;
              return (
                <li key={step.key}>
                  {finished && onStepClick ? (
                    <button
                      type="button"
                      onClick={() => onStepClick(step.key)}
                      className="group flex w-full items-center gap-3 rounded px-2 py-2 text-left text-sm hover:bg-white/5"
                    >
                      {marker}
                      <span className="group-hover:text-brand-gold group-hover:underline underline-offset-2">{step.label}</span>
                      {status}
                    </button>
                  ) : (
                    <div className="flex items-center gap-3 px-2 py-2 text-sm" aria-current={active ? 'step' : undefined}>
                      {marker}
                      <span className={active ? 'font-semibold text-white' : finished ? 'text-white' : 'text-white/40'}>
                        {step.label}
                      </span>
                      {status}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>

        <div className="min-w-0">{children}</div>
      </div>
    </div>
  );
}
