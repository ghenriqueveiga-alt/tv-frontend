export const environment = {
  production: true,
  adsense: {
    publisherId: '',  // ca-pub-XXXXXXXXXXXXXXXX
    slotSideRail: '', // Slot ID for left/right rail ads
  },
  API_URL: '',
  lowBandwidth: false,
  // mesmo host (nginx faz proxy de /auth/ para o keycloak)
  keycloak: {
    url: '',
    realm: 'tv',
    clientId: 'tv-frontend',
  },
  timezoneOffsetHours: 0,
  donations: {
    bitcoin: 'bc1qmp9z67g7w7w36e0q5swdqhmhzd9dka0p6jmah2',
    ethereum: '0x6741678F5a82A999c4aA639499D0d6E4db30872f',
    binance: '0xE240c9D767938de8e07b0261272b692a6072a876', // BNB Chain
    solana: '8261Mjoa7aEPkhdg43HJryL1xHSwZWrL4mmqvnyYmPWH',
    monero: '',
    polygon: '0xE240c9D767938de8e07b0261272b692a6072a876',
    lightning: '',
  },
};
