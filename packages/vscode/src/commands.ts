// Every command the extension registers. package.json must contribute exactly these (a test checks).
export const COMMANDS = [
  'noctan.init',
  'noctan.check',
  'noctan.deploy',
  'noctan.retrieve',
  'noctan.baseline',
  'noctan.log',
  'noctan.backup',
  'noctan.chooseBackup',
  'noctan.backupAdd',
  'noctan.showRun',
  'noctan.selectOrg',
  'noctan.refresh',
  'noctan.showOutput',
] as const;

/** The six operations that match `sf noctan` commands. */
export const CORE_COMMANDS = ['noctan.init', 'noctan.check', 'noctan.deploy', 'noctan.retrieve', 'noctan.baseline', 'noctan.log'] as const;
