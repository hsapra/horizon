export function Choice({
  name,
  checked,
  onChange,
  title,
  detail,
  disabled = false,
}: {
  readonly name: string;
  readonly checked: boolean;
  readonly onChange: () => void;
  readonly title: string;
  readonly detail: string;
  readonly disabled?: boolean;
}) {
  return (
    <label
      className={`flex items-start gap-3 py-3 ${disabled ? "cursor-default opacity-60" : "cursor-pointer"}`}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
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
