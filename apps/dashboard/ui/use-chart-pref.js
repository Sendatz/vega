import { useReducer } from "react";
import { getScoped, setScoped } from "./prefs.js";

export function useChartPref(scope, initial, valid) {
  const [, update] = useReducer((revision) => revision + 1, 0);
  const stored = getScoped("chartDisplay", scope);
  const value = valid(stored) ? stored : initial;
  return [value, (next) => {
    setScoped("chartDisplay", scope, next);
    update();
  }];
}

export const isBoolean = (value) => typeof value === "boolean";
export const isStringList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string");
