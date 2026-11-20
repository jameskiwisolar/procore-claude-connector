/** Email-domain and company allowlists. */
import { getConfig } from "./config";

export function emailDomainAllowed(email: string | null | undefined, domains: string[] = getConfig().allowedEmailDomains): boolean {
  if (domains.length === 0) return true;
  if (!email) return false;
  const at = email.lastIndexOf("@");
  if (at < 1) return false;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domains.includes(domain);
}

export function companyAllowed(companyId: string | number, allowed: string[] = getConfig().allowedCompanyIds): boolean {
  if (allowed.length === 0) return true;
  return allowed.includes(String(companyId));
}
