// EAS supplies the project UUID when a fork is linked. Firebase credentials
// stay local or are supplied by an EAS file environment variable.
module.exports = ({config}) => {
  const personal = process.env.BREADBOARD_PERSONAL_IOS === "1";
  const projectId = personal ? undefined : process.env.BREADBOARD_EAS_PROJECT_ID || config.extra?.eas?.projectId;
  const googleServicesFile = personal ? undefined : process.env.BREADBOARD_GOOGLE_SERVICES_FILE || config.android?.googleServicesFile;
  return {
    ...config,
    // A free personal profile cannot sign the APNs entitlement. Keep local
    // file picking and QR pairing independent of Apple developer services.
    ...(personal && {
      // Removing the plugin would let Expo autolink it again with its defaults.
      plugins: config.plugins.map(entry => {
        const [name, options] = Array.isArray(entry) ? entry : [entry];
        return name === "expo-notifications"
          ? [name, { ...options, enableRemoteNotifications: false }]
          : entry;
      }),
    }),
    android: { ...config.android, ...(googleServicesFile && {googleServicesFile}) },
    extra: { ...config.extra, hasFirebase: !!googleServicesFile,
      ...(personal && {personalIOS:true}),
      ...(projectId && {eas:{...config.extra?.eas,projectId}}) },
  };
};
