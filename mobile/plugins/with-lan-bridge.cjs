const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("expo/config-plugins");
const { networkInterfaces } = require("node:os");
const { isIPv4 } = require("node:net");
const { mkdir,writeFile } = require("node:fs/promises");
const path = require("node:path");

// The release build is personal to this PC. Match the host chosen by
// dashboard/src/lib/mobile/wifi.ts. Never enable a wildcard or a whole LAN.
function laptop(interfaces) {
  return Object.entries(interfaces).filter(([name]) =>
    !/^(?:lo\d*|utun|tailscale|vpn|tun\d*|ppp|wsl|vEthernet|vbox|virtualbox|vmware|br-|docker|vet[h]|zerotier|wireguard|hamachi)|virtual/i.test(name))
    .flatMap(([name,values])=>(values||[]).filter(ip=>!ip.internal && ip.family==="IPv4" &&
      isIPv4(ip.netmask) && ip.netmask!=="0.0.0.0" && isIPv4(ip.address) &&
      /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip.address)).map(ip=>({...ip,name})))
    .sort((a,b)=>Number(/wi-?fi|wlan|wireless/i.test(b.name))-Number(/wi-?fi|wlan|wireless/i.test(a.name)))[0]?.address;
}
function networkPolicy(interfaces) {
  const address=laptop(interfaces);
  const rule=address ? '\n  <domain-config cleartextTrafficPermitted="true">\n' +
    '    <domain includeSubdomains="false">'+address+'</domain>\n  </domain-config>' : '';
  return '<?xml version="1.0" encoding="utf-8"?>\n<network-security-config>\n'+
    '  <base-config cleartextTrafficPermitted="false" />'+rule+'\n</network-security-config>\n';
}
module.exports = config => {
  config=withAndroidManifest(config, app=>{
    const attrs=AndroidConfig.Manifest.getMainApplicationOrThrow(app.modResults).$;
    attrs["android:usesCleartextTraffic"]="false";
    attrs["android:networkSecurityConfig"]="@xml/breadboard_network_security";
    return app;
  });
  return withDangerousMod(config,["android",async app=>{
    const dir=path.join(app.modRequest.platformProjectRoot,"app/src/main/res/xml");
    await mkdir(dir,{recursive:true});
    await writeFile(path.join(dir,"breadboard_network_security.xml"), networkPolicy(networkInterfaces()));
    return app;
  }]);
};
module.exports.networkPolicy=networkPolicy;

// A cached Android prebuild can outlive a DHCP lease. Check against the
// current interface without printing the laptop address to the build log.
if(require.main===module){
  const {readFileSync}=require("node:fs");
  const main=path.join(__dirname,"../android/app/src/main");
  let current=false;
  try {
    const manifest=readFileSync(path.join(main,"AndroidManifest.xml"),"utf8");
    const policy=readFileSync(path.join(main,"res/xml/breadboard_network_security.xml"),"utf8");
    current=manifest.includes('android:networkSecurityConfig="@xml/breadboard_network_security"') &&
      manifest.includes('android:usesCleartextTraffic="false"') &&
      policy.replace(/\r\n/g,"\n")===networkPolicy(networkInterfaces());
  }catch(error){if(error.code!=="ENOENT")throw error;}
  process.stdout.write(current?"current":"rebuild");
}
