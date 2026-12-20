// Values that belong to whoever builds the app, read from the environment so
// that none of them is committed: the EAS project that Expo push tokens are
// issued for, and the Firebase file Android needs to receive push
// notifications. Without them the app builds and runs, and the notification
// settings say that push is not set up in this build. See docs/privacy.md.
module.exports = ({ config }) => {
  const projectId = process.env.SOTDAE_EAS_PROJECT_ID;
  const googleServicesFile = process.env.SOTDAE_GOOGLE_SERVICES_FILE;
  return {
    ...config,
    android: { ...config.android, ...(googleServicesFile ? { googleServicesFile } : {}) },
    extra: { ...config.extra, ...(projectId ? { eas: { projectId } } : {}) },
  };
};
