import { z } from "zod";
import { accountLabelSchema } from "./connections.js";
import { contactEmailInputSchema } from "./crm.js";
import { FAIRE_TOOLKIT } from "./oauth-toolkits.js";
import { actionOutSchema, idSchema, instantSchema, obj, targetCmd } from "./primitives.js";
import { faireBuyerIdSchema, orderNumberSchema } from "./shopify.js";

/** Connections C-44: an owner ties one customer to one Faire retailer, because Faire gives no buyer address to match. */
export const BUYER_LINK_CREATE_ACTION = "connection.buyer-link.create";
export const BUYER_LINK_END_ACTION = "connection.buyer-link.end";
/** Neither is ever a proposal, a token's or an agent's (C-44). */
export const BUYER_LINK_ACTIONS = Object.freeze([BUYER_LINK_CREATE_ACTION, BUYER_LINK_END_ACTION] as const);

export const buyerSchema = obj({ id: faireBuyerIdSchema, name: accountLabelSchema });
export const previewBuyerLinkRequestSchema = obj({ orderNumber: orderNumberSchema });
export const previewBuyerLinkResponseSchema = obj({ buyer: buyerSchema, email: contactEmailInputSchema });
/** What the owner was shown comes back with the yes: anything else by then is a change they did not see. */
export const createBuyerLinkRequestSchema = obj({
  orderNumber: orderNumberSchema, buyerId: faireBuyerIdSchema, email: contactEmailInputSchema,
});
export const buyerLinkSchema = obj({
  id: idSchema, toolkit: z.literal(FAIRE_TOOLKIT), buyer: buyerSchema, email: contactEmailInputSchema,
  linkedAt: instantSchema, expiresAt: instantSchema, status: z.enum(["active", "expired", "address_changed"]),
});
export type BuyerLink = z.infer<typeof buyerLinkSchema>;
export const buyerLinkResponseSchema = obj({ link: buyerLinkSchema.nullable() });
export type BuyerLinkResponse = z.infer<typeof buyerLinkResponseSchema>;

/** The link that was on the screen: one made since is another link, and ending it was not asked for. */
export const endBuyerLinkRequestSchema = obj({ linkId: idSchema });

/** IDs of ours only: these are kept in the action log and the outbox, which no erasure of a link reaches. */
const linkIds = obj({ linkId: idSchema, contactId: idSchema, connectionId: idSchema });
const contactCmd = targetCmd("contact", "contactId");
export const createBuyerLinkCommandSchema = contactCmd(BUYER_LINK_CREATE_ACTION, linkIds);
export const createBuyerLinkOutputSchema = actionOutSchema(linkIds);
export const endBuyerLinkCommandSchema = contactCmd(BUYER_LINK_END_ACTION, obj({ contactId: idSchema, linkId: idSchema }));
export const endBuyerLinkOutputSchema = actionOutSchema(obj({ contactId: idSchema, linkId: idSchema }));
