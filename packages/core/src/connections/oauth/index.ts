import type { OauthToolkit } from "@zs/contracts";
import { etsy } from "./etsy.js";
import { faire } from "./faire.js";
import { klaviyo } from "./klaviyo.js";
import type { OauthProvider, OauthTool } from "./provider.js";
import { shippo } from "./shippo.js";

export const OAUTH_PROVIDERS: Readonly<Record<OauthToolkit, OauthProvider>> = Object.freeze({ etsy, klaviyo, shippo, faire });
export const oauthProvider = (toolkit: string): OauthProvider | undefined =>
  Object.hasOwn(OAUTH_PROVIDERS, toolkit) ? OAUTH_PROVIDERS[toolkit as OauthToolkit] : undefined;
export const oauthTool = (toolkit: string, name: string): OauthTool | undefined =>
  oauthProvider(toolkit)?.tools.find((t) => t.name === name);
export type { OauthClient, OauthProvider } from "./provider.js";
