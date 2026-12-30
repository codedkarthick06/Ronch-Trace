import { getDatabase } from "@netlify/database";
import { handle, wrap } from "../../server/app.mjs";

let db;
export default async (req, context) => {
  db ??= wrap(getDatabase().pool);
  return handle(req, db, { setupCode: Netlify.env.get("SETUP_CODE"), ip: context.ip });
};
export const config = { path: "/api/*" };
