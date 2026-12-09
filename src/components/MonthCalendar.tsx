interface DayAvailability {
  date: string; // YYYY-MM-DD
  hasAvailability: boolean;
}

interface Props {
  month: string; // "YYYY-MM"
  onMonthChange: (month: string) => void;
  days: DayAvailability[];
  selectedDate: string; // "YYYY-MM-DD" or ''
  onSelectDate: (date: string) => void;
  loading?: boolean;
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Color coding matches the reference screenshot: solid gold = selected,
// gold outline = has availability (selectable), muted/disabled =
// genuinely no availability that day (not selectable at all — clicking
// does nothing, same as a disabled button, rather than showing empty
// slots after the fact).
export default function MonthCalendar({
  month,
  onMonthChange,
  days,
  selectedDate,
  onSelectDate,
  loading,
}: Props) {
  const [year, monthNum] = month.split('-').map(Number);
  const firstOfMonth = new Date(Date.UTC(year, monthNum - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const startWeekday = firstOfMonth.getUTCDay(); // 0 = Sunday

  const availabilityMap = new Map(days.map((d) => [d.date, d.hasAvailability]));

  const cells: { date: string | null; hasAvailability: boolean }[] = [];
  for (let i = 0; i < startWeekday; i++) cells.push({ date: null, hasAvailability: false });
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(monthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    cells.push({ date: dateStr, hasAvailability: availabilityMap.get(dateStr) ?? false });
  }

  function prevMonth() {
    const d = new Date(Date.UTC(year, monthNum - 2, 1));
    onMonthChange(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }

  function nextMonth() {
    const d = new Date(Date.UTC(year, monthNum, 1));
    onMonthChange(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }

  const monthLabel = firstOfMonth.toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <button
          type="button"
          onClick={prevMonth}
          className="px-3 py-1 border border-white/30 rounded hover:border-brand-gold"
        >
          ‹
        </button>
        <span className="font-display font-extrabold">{monthLabel}</span>
        <button
          type="button"
          onClick={nextMonth}
          className="px-3 py-1 border border-white/30 rounded hover:border-brand-gold"
        >
          ›
        </button>
      </div>

      {loading && <p className="text-sm text-brand-cream-muted mb-2">Loading availability…</p>}

      <div className="grid grid-cols-7 gap-1 text-center text-xs text-brand-gray mb-1">
        {WEEKDAY_LABELS.map((d) => (
          <div key={d}>{d}</div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-1">
        {cells.map((cell, i) => {
          if (!cell.date) return <div key={`blank-${i}`} />;
          const isSelected = cell.date === selectedDate;
          return (
            <button
              key={cell.date}
              type="button"
              disabled={!cell.hasAvailability}
              onClick={() => onSelectDate(cell.date!)}
              className={[
                'aspect-square rounded text-sm transition-colors',
                isSelected
                  ? 'bg-brand-gold text-brand-black font-display font-extrabold'
                  : cell.hasAvailability
                    ? 'border border-brand-gold text-white hover:bg-brand-gold/10'
                    : 'text-brand-gray cursor-not-allowed',
              ].join(' ')}
            >
              {Number(cell.date.slice(-2))}
            </button>
          );
        })}
      </div>
    </div>
  );
}
