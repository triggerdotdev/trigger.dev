type Visibility = "readable" | "secret";
export type ValueKind = Visibility | "proxy";

type ValueSelection = {
  visibility: Visibility;
  vault: boolean;
  secretTouched: boolean;
};

export function selectValueKind(state: ValueSelection, kind: ValueKind): ValueSelection {
  if (kind === "proxy") return { ...state, vault: true };
  return {
    visibility: kind,
    vault: false,
    secretTouched: state.secretTouched || state.visibility !== kind,
  };
}
