// Org connections through the sf CLI's stored logins, the same way `sf noctan` connects.
// No org logic lives here: everything the extension asks of an org goes through the core.
import { AuthInfo, Org, StateAggregator } from '@salesforce/core';
import { OrgClient, SalesforceOrg } from '@sf-devops-kit/core';

export type OrgFactory = (aliasOrUsername: string | undefined) => Promise<OrgClient>;

/** A login the sf CLI has stored on this machine, for the org picker. */
export type KnownOrg = { username: string; alias?: string; instanceUrl?: string; isScratch?: boolean };

export type OrgLister = () => Promise<KnownOrg[]>;

export const connectOrg: OrgFactory = async (aliasOrUsername) => {
  const org = await Org.create(aliasOrUsername ? { aliasOrUsername } : {});
  const username = org.getUsername();
  let alias: string | undefined;
  try {
    const state = await StateAggregator.getInstance();
    alias = username ? state.aliases.get(username) || undefined : undefined;
  } catch {
    alias = undefined;
  }
  return SalesforceOrg.connect(org.getConnection(), org.getOrgId(), alias || aliasOrUsername);
};

/** Reads the logins stored by the sf CLI. Reads local files only; it doesn't contact any org. */
export const listOrgs: OrgLister = async () => {
  try {
    const auths = await AuthInfo.listAllAuthorizations();
    return auths
      .filter((a) => !a.error && a.username)
      .map((a) => ({
        username: a.username,
        alias: a.aliases?.[0],
        instanceUrl: a.instanceUrl,
        isScratch: a.isScratchOrg,
      }))
      .sort((x, y) => (x.alias || x.username).localeCompare(y.alias || y.username));
  } catch {
    return [];
  }
};
