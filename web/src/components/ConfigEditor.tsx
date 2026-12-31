import type { ConfigLayer } from "../../../src/core/types.ts";
import { api, type Overrides } from "../api/client.ts";
import { useResource } from "../api/hooks.ts";
import { getPath, inherited, type Setting, setPath } from "../lib/config.ts";

interface Field {
  path: string;
  label: string;
  /** A list holds the choices; "backend" offers what the server has. */
  type: "text" | "number" | readonly string[] | "boolean" | "backend";
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const roleFields = (role: string): Field[] => [
  { path: `roles.${role}.backend`, label: "Backend", type: "backend" },
  { path: `roles.${role}.model`, label: "Model", type: "text" },
  { path: `roles.${role}.effort`, label: "Effort", type: EFFORTS },
  { path: `roles.${role}.timeoutMinutes`, label: "Timeout (min)", type: "number" },
  { path: `roles.${role}.prompt`, label: "Prompt", type: "text" },
];

const GROUPS: { id: string; title: string; fields: Field[] }[] = [
  ...["planner", "worker", "validator", "resolver", "auditor"].map((role) => ({
    id: role,
    title: role[0]!.toUpperCase() + role.slice(1),
    fields: roleFields(role),
  })),
  {
    id: "run",
    title: "Runs",
    fields: [
      { path: "run.recipe", label: "Recipe", type: ["default", "quick", "best-of-n"] },
      { path: "run.maxFixRounds", label: "Fix rounds", type: "number" },
      { path: "run.concurrency", label: "Stories at once", type: "number" },
      { path: "run.bestOf", label: "Candidates (best-of-n)", type: "number" },
    ],
  },
  { id: "plan", title: "Plans", fields: [{ path: "plan.detail", label: "Task guidance", type: ["auto", "tasks", "none"] }] },
  {
    id: "git",
    title: "Git",
    fields: [
      { path: "git.finalize", label: "When finished", type: ["pr", "push", "none"] },
      { path: "git.draftPr", label: "Open PRs as drafts", type: "boolean" },
      { path: "git.branchTemplate", label: "Branch name", type: "text" },
    ],
  },
];

export type ConfigGroup = "planner" | "worker" | "validator" | "resolver" | "auditor" | "run" | "plan" | "git";

/**
 * Settings with their effective value and the layer it comes from. With
 * `onChange`, `value` holds the overrides of the layer named `editing`.
 */
export function ConfigEditor({ layers, editing, value = {}, onChange, groups }: {
  layers: ConfigLayer[];
  editing?: string;
  value?: Overrides;
  onChange?: (value: Overrides) => void;
  groups?: ConfigGroup[];
}) {
  const shown = groups ? GROUPS.filter((group) => (groups as string[]).includes(group.id)) : GROUPS;
  const { data } = useResource("config", () => api.config());
  return (
    <div className="config">
      {shown.map((group) => (
        <fieldset key={group.id} className="config-group">
          <legend>{group.title}</legend>
          {group.fields.map((field) => {
            const own = getPath(value, field.path);
            const base = inherited(layers, editing ?? "", field.path);
            return (
              <label key={field.path} className="config-field">
                <span className="config-label">{field.label}</span>
                {onChange ? (
                  <Control field={field} backends={data?.backends ?? []} value={own} base={base.value} onChange={(v) => onChange(setPath(value, field.path, v))} />
                ) : (
                  <span className="mono">{String(base.value ?? "")}</span>
                )}
                <span className={own === undefined ? "source" : "source own"}>
                  {own === undefined ? base.source : `set here, was ${String(base.value)}`}
                </span>
              </label>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}

function Control({ field, backends, value, base, onChange }: {
  field: Field;
  backends: string[];
  value: Setting | undefined;
  base: Setting | undefined;
  onChange: (value: Setting | undefined) => void;
}) {
  if (field.type === "text" || field.type === "number") {
    const numeric = field.type === "number";
    return (
      <input
        type={numeric ? "number" : "text"}
        min={numeric ? 0 : undefined}
        placeholder={String(base ?? "")}
        value={value === undefined ? "" : String(value)}
        onChange={(e) => {
          const text = e.target.value;
          onChange(text === "" ? undefined : numeric ? Number(text) : text);
        }}
      />
    );
  }
  const options = field.type === "boolean" ? ["true", "false"] : field.type === "backend" ? backends : field.type;
  const known = value === undefined || options.includes(String(value)) ? options : [...options, String(value)];
  return (
    <select
      value={value === undefined ? "" : String(value)}
      onChange={(e) => {
        const text = e.target.value;
        onChange(text === "" ? undefined : field.type === "boolean" ? text === "true" : text);
      }}
    >
      <option value="">{String(base ?? "")} (inherited)</option>
      {known.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  );
}
