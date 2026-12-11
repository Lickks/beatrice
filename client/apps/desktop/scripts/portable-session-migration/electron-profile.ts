let profile: string;

export function setMediaProfile(directory: string) {
  profile = directory;
}

// The portable CLI reuses the desktop blob store with its selected data directory.
export const app = { getPath: () => profile };
