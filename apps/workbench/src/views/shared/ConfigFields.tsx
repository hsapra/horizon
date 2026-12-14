import type { ConfigField } from "../../api/controlPlane";
import { INPUT } from "./Rows";

const INPUT_TYPE: Record<ConfigField["type"], string> = {
  string: "text",
  secret: "password",
  url: "url",
  number: "number",
};

export function ConfigFields({
  fields,
  values,
  onChange,
}: {
  readonly fields: readonly ConfigField[];
  readonly values: Record<string, string>;
  readonly onChange: (values: Record<string, string>) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {fields.map((field) => {
        const label = `${field.label}${field.required || /optional/i.test(field.label) ? "" : " (optional)"}`;
        return (
          <input
            key={field.key}
            aria-label={label}
            placeholder={label}
            type={INPUT_TYPE[field.type]}
            value={values[field.key] ?? ""}
            autoComplete="off"
            onChange={(e) => onChange({ ...values, [field.key]: e.target.value })}
            className={`${INPUT} flex-1 basis-48`}
          />
        );
      })}
    </div>
  );
}
