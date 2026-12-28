import { createContext } from 'react';

export const WorkbenchSaveContext = createContext<{
  paused: boolean;
  // Register before sending, since the saving indicator may render after a tab click.
  begin: () => () => void;
} | null>(null);
