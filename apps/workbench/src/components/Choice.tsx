export function Choice({
  name,
  checked,
  onChange,
  title,
  detail,
}: {
  readonly name: string;
  readonly checked: boolean;
  readonly onChange: () => void;
  readonly title: string;
  readonly detail: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 py-3">
      <input
        type="radio"
        name={name}
        checked={checked}
        onChange={onChange}
        className="mt-1 accent-[var(--accent)]"
      />
      <span>
        <span className="block text-[13px] text-[var(--ink)]">{title}</span>
        <span className="block text-[12px] text-[var(--muted)]">{detail}</span>
      </span>
    </label>
  );
}
