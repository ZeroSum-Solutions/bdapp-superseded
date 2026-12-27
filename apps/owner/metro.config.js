const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// The workspace packages are TypeScript source that imports "./x.js", as Node wants. Metro looks for that exact file.
config.resolver.resolveRequest = (context, name, platform) => {
  const ours = name.startsWith(".") && name.endsWith(".js") && /[\\/]packages[\\/][^\\/]+[\\/]src[\\/]/.test(context.originModulePath);
  return context.resolveRequest(context, ours ? name.slice(0, -3) : name, platform);
};

module.exports = config;
