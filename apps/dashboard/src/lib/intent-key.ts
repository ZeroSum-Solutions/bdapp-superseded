import { useState } from "react";
import { createIntentKeys as create, type IntentKeys } from "@zs/client";
import { newId as defaultNewId } from "./id";

export { fingerprint, isDefinitive, type IntentKeys } from "@zs/client";
export const createIntentKeys = (newId: () => string = defaultNewId): IntentKeys => create(newId);
export const useIntentKey = () => useState(() => createIntentKeys())[0];
