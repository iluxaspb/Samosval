/* Test page only. Cache Storage holds application files, NEVER user data/API replies. */
'use strict';
const VERSION = '18157755b4f876f3';
const PREFIX = 'samosval-working-test-shell-';
const CACHE = PREFIX + VERSION;
const RECORDS = [{"url":"./index-working-test.html","sha256":"1eb2bfd93a110a81764d38a8820cc4ae4683902d63adc4b5c6b8f874289c2d5e"},{"url":"./manifest-working-test.webmanifest","sha256":"bf5d7bb06e376896fb23e52754eb46a14eeef07a94d3ac49f60ad5601b6c9a00"},{"url":"./working-test/app-map.json","sha256":"6e394c6ed90563717b21e21089b6349535db5675949ff5ebe225f7378f179234"},{"url":"./working-test/icons/icon-monochrome-192.png","sha256":"75b266ef8bb7810a287ede99544cd234126a5aea8f3f5d51db8327c9f4e6a0e4"},{"url":"./working-test/icons/icon-monochrome-512.png","sha256":"353526c486e31656efea530edace77fad9e7dcf870a24e560beab4e59da55d33"},{"url":"./working-test/icons/icon-monochrome-96.png","sha256":"8e5a2468e0ef346858ce9dcdc810e81774f6624c63802cb6d176869e234c0e88"},{"url":"./working-test/icons/icon-monochrome.svg","sha256":"02daf45432f8ae1365affbb0a5cf3e186c99a07726659414d242cc9b5c04fc56"},{"url":"./working-test/icons/icon-working-red-192.png","sha256":"8a86cc1a2a81a02eb0d7be88ae8610ecec7f1a89f97f20eaf6f7c7fd60b1d908"},{"url":"./working-test/icons/icon-working-red-192.svg","sha256":"a8569bcbc0390a5b31427db1c0707d36f0534b356f529ab1fe7af2c9afe8543b"},{"url":"./working-test/icons/icon-working-red-512.png","sha256":"e41a4cef695bff46e96d0df330f47656f5ecf484dbd0e060dd051e096c2cd8f3"},{"url":"./working-test/icons/icon-working-red-512.svg","sha256":"7089ce1360567ab3545b466d7cb8b6fa6515d8bf8ac3a049d1d326542f558ed5"},{"url":"./working-test/src/pwa.js","sha256":"23df546f048b9e868ae5e72f48e47a0577c31a2d3d047342cd5e9554872915a3"},{"url":"./working-test/src/storage.js","sha256":"3bc6797ecf3a7a8c2f80a2883b70c9c409165c98b636b824c360c11fc5cb4df9"},{"url":"./working-test/synology/change-feed-client.mjs","sha256":"b8fa073b842aacd04a7c103dafb1411e736a7649c5be581cc2355e6ce6e3e8b2"},{"url":"./working-test/synology/change-stream.mjs","sha256":"783a0a6443eb410ac1496361c24ef7b397fbf09b2b5cc950fd2d52080c6bdfe0"},{"url":"./working-test/synology/connection-check.mjs","sha256":"49fed396524762dfdae0d2e9c7d54a33c8d4c1220b282190128919c5a4a918d7"},{"url":"./working-test/synology/firebase-test-config.mjs","sha256":"57e9df260b68dfdfa32de558fd48457661e63ff0380bc16aeb1df0f9bfa5d2e6"},{"url":"./working-test/synology/line-transport.mjs","sha256":"52540dbda1896bed4abdd800f76b35f8acad16ffb6ec21c9acfd0b45ec123bcd"},{"url":"./working-test/synology/migration-export.html","sha256":"bf917c5dfd16306dd13b7ee65956483d453ec54ac3ddb7882b0908827cad7a3a"},{"url":"./working-test/synology/migration-export.mjs","sha256":"d9b864b5638892fac1c73195ff38ca4b0c41eed4e2924b74d6f5373d2b6de616"},{"url":"./working-test/synology/migration-snapshot.mjs","sha256":"bc6a90c3f46317fda4edf3c6d806834debba9503551a813d52810d2c60b0db09"},{"url":"./working-test/synology/session-client.mjs","sha256":"3449a1fe532c413a52649e24f18899b38a12038b023b2f05a99b59c257c7ead4"},{"url":"./working-test/synology/tabel-remote.mjs","sha256":"7cafa92bc5db05ba6f1a4300f3aa182401469edee9933254bead5b5b93a239cb"},{"url":"./working-test/tabel/ACCEPTANCE.md","sha256":"fe4e0dd412bc15b3d7477d4ad74b85fd78a8e3e807ee49d266e9a08979839e7b"},{"url":"./working-test/tabel/CHANGED_FILES.txt","sha256":"a20747092746ef14b9e551351ba46ddd789ef037e5c8b5d683d9f799b1755f32"},{"url":"./working-test/tabel/CHANGELOG.md","sha256":"b29d768b7fc34bfb06a137e2138dad0da3d9c0b169a559c3bbafacffc5da55a8"},{"url":"./working-test/tabel/ETALON_PERVOGO_LISTA.jpg","sha256":"9038db2903c28154060601f371fddef765b2735d94aecdc72b98443860b742e3"},{"url":"./working-test/tabel/PROTECTED_CHANGES.md","sha256":"a6721ac8a657adbeb6cfd4d6b577aab8ad1de5e17884b36dd560b6998071ca41"},{"url":"./working-test/tabel/README.md","sha256":"5652230706f448a6371b94032693058ca88ee842b3a0ad6b00e6ac3e6acf86b0"},{"url":"./working-test/tabel/SPECIFICATION.md","sha256":"0b3b19afcf279ac3504f68684fcf7635f9a6dc9f05ed70c8d25a7a0b5e086898"},{"url":"./working-test/tabel/app.mjs","sha256":"dca1cd65378fc0c94b4b9f41520a959f1169a24ad4c21d045adb649ac3bd8065"},{"url":"./working-test/tabel/catalog.mjs","sha256":"598ead803702aea2060956ecbac3ef2ffe68652d8c9fabd84ac154bbde1e1757"},{"url":"./working-test/tabel/domain.mjs","sha256":"597748f872aa45c73ca1f91a463b16f97190d6988cfcdd323a9b3148bc7d9d23"},{"url":"./working-test/tabel/editor.mjs","sha256":"876614080d9e3ff2f0fa45b196251cc4e75d2bf96f06b2aa8d600277ce294c71"},{"url":"./working-test/tabel/entry.mjs","sha256":"fde4a95e6083e37c51f5db3ba66ce38753dfb1faaeb83f65d49ade4055f93811"},{"url":"./working-test/tabel/firestore.sandbox.rules","sha256":"72dcd8fbc595af5b04c987cd4cb5d69e4b7a532e930f71cd7256178ffac4804e"},{"url":"./working-test/tabel/forms.mjs","sha256":"b3b4e9197270345a559ea07552674e2992f67f4946b54033926ba3704a64a923"},{"url":"./working-test/tabel/plugin.js","sha256":"9ab13bc8c55d2901181a5592e24bf4c861c0cfedf8010e0eb511a2be6c216fb3"},{"url":"./working-test/tabel/prepare-protected-diffs.py","sha256":"a9d91174400a2915d4d1006bb5c9bf5450c65449eb86882862a3a1ac11cbbd20"},{"url":"./working-test/tabel/proposals/FIREBASE-READINESS-20261027.md","sha256":"9a6a10be1df1d48d127c60208b67054ca6bbc104b65731f76e0ca3c2cba00ca7"},{"url":"./working-test/tabel/proposals/firebase-integration-NOT-APPLIED.patch","sha256":"cab5e01b99d6f54f31a82cae4a81386e1e057cc14094e555804617ce2d92932f"},{"url":"./working-test/tabel/proposals/firebase-live-deployment.json","sha256":"9f3092d6a2eaa07ff07b48c56ceb0ce2ebace63043886f665a603587dbae3c0a"},{"url":"./working-test/tabel/proposals/firebase-live-integration.patch","sha256":"a950bb720c5ca3a720c3290cf354d6135cec7f5054b0dc04739ff564e3b8f1e8"},{"url":"./working-test/tabel/proposals/firebase-published-confirmation-20261027.jpg","sha256":"2bc3bf4fb2578f7d84742d32da5897624f4ed50a963ab153e0a3a2cb46c6a660"},{"url":"./working-test/tabel/proposals/firestore.integrated-emulator.rules","sha256":"c0323524eb2245dcba0fdbaaf03a10cd8430281a9ff20cf890b38336785b701e"},{"url":"./working-test/tabel/proposals/firestore.live-before-20261027.rules","sha256":"e073000015c65828676523437b2aa601dffa3803f6cbda5c51e364ba2f26c422"},{"url":"./working-test/tabel/proposals/firestore.live-integrated.rules","sha256":"6671496d0a6c259355b19f2a732e4b40b294a066b05744e2c2e60fddb719308c"},{"url":"./working-test/tabel/releases/3.4.16-files.txt","sha256":"b1ae6ac6d8ebce2234f4c78fe8e00f0e468b4e269bbc8e42f2c234996869c5d7"},{"url":"./working-test/tabel/releases/3.4.16.md","sha256":"a0dd5679307719e77ba4c14183c5aa83ac1a89fdf587dbd04ebbd1c1ffa8b39c"},{"url":"./working-test/tabel/report.mjs","sha256":"fb072967cc642b0cdeb1db9e71d16a2c84bdb8eb1d50a29e7c1ac7807565ddab"},{"url":"./working-test/tabel/request.mjs","sha256":"ffbe528d2fba452439ce1fb74ee8700af0159335eb4538da2cf41059ee62bb8c"},{"url":"./working-test/tabel/service.mjs","sha256":"fd860d23f2a64c2891b9335a4c360dbd13afa99afb6e335b3ee49862a258bfc2"},{"url":"./working-test/tabel/settings.mjs","sha256":"3dfdafac5465bdf06faff877fb0f98f165c130739f93bb4a14cebfc910043846"},{"url":"./working-test/tabel/shift.mjs","sha256":"f576b7f9e311605fe9ef5c8c4dce3140b14aaed385c0181ee0fe9bfee7b9575e"},{"url":"./working-test/tabel/storage-core.mjs","sha256":"4a98267009e04ac55df3136e32074541bc7579c27aad82910597ad6b9c3e9c3e"},{"url":"./working-test/tabel/tabel.css","sha256":"3b09afeed246adda5eec26fdd175ac61e504f8dd78ce54c1361cd40dd41411fe"},{"url":"./working-test/tabel/test-results.json","sha256":"16bc5b1416b3a85dd0a998a283d4c69978c14ec97d9229060afb9b041ebf872a"},{"url":"./working-test/tabel/ui.mjs","sha256":"22076e454243b03c9f7c3b35a4806634eac20f6cd3cebf004a9f6f2255e09970"},{"url":"./working-test/tabel-v2/FIREBASE-SETUP.md","sha256":"38c14e3d0b07ecb7f2ca2553b5962aa99883a6b65b136cba28f4fd442485fb86"},{"url":"./working-test/tabel-v2/PLAN-2026-10-28.txt","sha256":"b5899ec8f252058b1350f858b6e9a1accb5bd93e0d9937778ecdc4d19b06493e"},{"url":"./working-test/tabel-v2/README.md","sha256":"4fa537afc4fd6807b4953ee76e06f792fd531b47d2f2806e5177251f806672af"},{"url":"./working-test/tabel-v2/backend.mjs","sha256":"a2637a3c03769373d8f28e0495b5541e52ba578a0eb9eb9bb321f71e7cffa81e"},{"url":"./working-test/tabel-v2/catalog.mjs","sha256":"ba3f39024f12c0420f93134cbc979bc8063954e42a9fbe6ad6953e916f557dda"},{"url":"./working-test/tabel-v2/cell-borders.mjs","sha256":"aaf489d208d1717f7cea54858a8fcefb65da63f4b68c515daf353ed60419afec"},{"url":"./working-test/tabel-v2/cell-merge.mjs","sha256":"c4d066c64a69866fac4d31e417835e605d40a83d8bb2e8724539bc85a3673645"},{"url":"./working-test/tabel-v2/color-palette.mjs","sha256":"b2383a2455b3bf2c846db7f754964af4b49cfde9b3ceb121807fe641257c3860"},{"url":"./working-test/tabel-v2/conflict-view.mjs","sha256":"2d9b441ece9e2514229e0724c64041118dfd14aa2f9822a8afae691611ea2b69"},{"url":"./working-test/tabel-v2/domain.mjs","sha256":"a5c2a103e7bd7e60ae853366421dd399f7558d9118a4b7ec1b24715dba1d4618"},{"url":"./working-test/tabel-v2/entry.mjs","sha256":"5a583514941814c17686a2fc20b64f7d8510252418504c7dd30e1a8dcb0c5ded"},{"url":"./working-test/tabel-v2/file-transfer.mjs","sha256":"8ff03a2307c0b53eb05fffd1c6e8c7a466d77d781d56910d2da6c65f63450679"},{"url":"./working-test/tabel-v2/formula-catalog.mjs","sha256":"7463d9a22af0e8024a404a87ef07bec4c2135e5c1b7c5253dfeb61553db16149"},{"url":"./working-test/tabel-v2/formula-engine.mjs","sha256":"86ae1a034542b10542065d390998efe577eaa30a0b60401cdf94ea59e3e3432d"},{"url":"./working-test/tabel-v2/formula-help.mjs","sha256":"0d4b12b67f45112ee27a7cef5bfe90bdeac1c41ed6a464aaeecd4b12d275156e"},{"url":"./working-test/tabel-v2/formula-syntax.mjs","sha256":"3cc6a5eeaf4e2a3122d6f935f54c8453c1f7dca4e361ea277ba8cdf32648926b"},{"url":"./working-test/tabel-v2/grid.mjs","sha256":"729e68a07debce8538264ccd76f31e17cbf496e1b836fc3de415ae2122456442"},{"url":"./working-test/tabel-v2/history-view.mjs","sha256":"1e394ecf298456aa01c0103ba7d361764381d2f465bf569bfc1e520fb1b95401"},{"url":"./working-test/tabel-v2/legacy-equipment.mjs","sha256":"a7240a6e395d4b2aaf323caa74a6aa26b3f02093bc796e7d39c875ab6cf92248"},{"url":"./working-test/tabel-v2/line-materials.mjs","sha256":"3966c907ac1e1e3d8f1081800c9f03d88594399843776ad335d06a47447fd946"},{"url":"./working-test/tabel-v2/line.mjs","sha256":"3b5549939ca7696774f20304c201bd706410424696b41ce89d2da856ce44d8c2"},{"url":"./working-test/tabel-v2/material-transfer.mjs","sha256":"b0fd237ab1b0983fc9c4af6b9afc5bef66743753da74774751896d019baaf927"},{"url":"./working-test/tabel-v2/merge-record.mjs","sha256":"cc8b8059761b7da46292e5dc8a2545d8f0cd36496bf177df70487b9c161a7ceb"},{"url":"./working-test/tabel-v2/messages.mjs","sha256":"6bdb0f8ab400d589286e93b7a1b9af44e774713c7a423a4d9eda6894a3515027"},{"url":"./working-test/tabel-v2/migration.mjs","sha256":"9444ec78ad96e9398f16f28936d487c9f12473cd4182bd0bd4bc559f6a0ea532"},{"url":"./working-test/tabel-v2/number-input.mjs","sha256":"5e97ba9037215fa87821560a6d9ebfbb4317dd14af8b5d8f62b821b191e4d111"},{"url":"./working-test/tabel-v2/object-default.mjs","sha256":"d875666383c5138a47f652d5c1ec149351683350351738394a9fa54d923f115e"},{"url":"./working-test/tabel-v2/online-policy.mjs","sha256":"026f0e039c1744573afa1bb4199da5e154a983ac0984e5614391964a9229e86e"},{"url":"./working-test/tabel-v2/pdf-transfer.mjs","sha256":"48fe8f20c2a4a3bdc3bccb3ecb624292e05fef8a6dea05e8a3613a2da1d10b7e"},{"url":"./working-test/tabel-v2/permissions.mjs","sha256":"88c1ccb5634f7de93d8be804005ae8b0334bf767aa6ba1e65c7dc912f06482f5"},{"url":"./working-test/tabel-v2/presence-nas.mjs","sha256":"2cfb6ef095821a815f250f89d061777ec6d2882f8e2961ed424653fb41bc55f7"},{"url":"./working-test/tabel-v2/presence.mjs","sha256":"1f7a923313a2c33248cdc0e12c817bebe1ceb982e92b40f7f38ccce9bd5d288f"},{"url":"./working-test/tabel-v2/read-flight.mjs","sha256":"c717790fce4999d16a8d8e37387fe07753a89377a08fbd93dffcaaccf81c6ce2"},{"url":"./working-test/tabel-v2/request-address.test.mjs","sha256":"1c1589ca9b65f34f0ab996518915f95432abdc0822a490c658c6164dbcead19b"},{"url":"./working-test/tabel-v2/request-domain.mjs","sha256":"632077cb4fed5307c9e8549de3fed0759fe15207b5a11701c6ac26345d039ebc"},{"url":"./working-test/tabel-v2/settings-menu.mjs","sha256":"145cacff52610d5008ef0e5795e39d7ad2dec20fb522a31fea962a6a593fc23e"},{"url":"./working-test/tabel-v2/sheet-access.mjs","sha256":"46d29ea6e8bea20d8723a42c022b2db8b052c2b45e762ed4876958112175cd91"},{"url":"./working-test/tabel-v2/shift-attribution.mjs","sha256":"9a8154cab618bd7fe021a7a2241463ce7fe196ea1937d0980a54c4ed36595ca2"},{"url":"./working-test/tabel-v2/shift-cards.mjs","sha256":"dc2bebac72a53f6db32b71caa1186b05d3ae01c2be97ce643b34a7963458ace6"},{"url":"./working-test/tabel-v2/store.mjs","sha256":"ebbe5508cd6bf4e6808099e82ec641dbc09210b67179fb7157f183a828e8c7c9"},{"url":"./working-test/tabel-v2/summary.mjs","sha256":"06a86c7b564329ca2f7c0874c33281389d19d329687daf4ded9d57854b1ad377"},{"url":"./working-test/tabel-v2/table-domain.mjs","sha256":"48747be96fdbfd5a2659143e273ae593a453121dd9aa76773c7ccdc262d05747"},{"url":"./working-test/tabel-v2/ui.css","sha256":"23bd0c0275cabbd4806ba67ce855edb6443f2c023ef7dab7370c36a0d7bdb48a"},{"url":"./working-test/tabel-v2/ui.mjs","sha256":"cd0fdf2d404c01d6240ed4885e2a216686bf2ac3c1230bffabcaae643abf1ef9"},{"url":"./working-test/tabel-v2/view.html","sha256":"08513346c5c9ce5f65b8e3fbd76bc5f226117ac843582a80c71b0542f197ba5c"},{"url":"./working-test/tabel-v2/workspace.css","sha256":"d0ea7bcf39a24b641de9300d305a04ca89968bd688b148db47f848dc700fe9fe"},{"url":"./working-test/tabel-v2/workspace.mjs","sha256":"dd08fc03cb7be66fee6bc298d435467bdc468d7abee47775e0fc4750a1b188b7"},{"url":"./working-test/vendor/Caveat-OFL.txt","sha256":"1f9d81d094273d82f3898a1ee8b598a717d050ecbf5ff7bede105b704880157b"},{"url":"./working-test/vendor/ExcelJS-LICENSE.txt","sha256":"2ed526b7e7c7681dc2347995b5036ddf73dc27d0539cdea59b6d4a72b63a57a0"},{"url":"./working-test/vendor/Firebase-LICENSE.txt","sha256":"065e45b5674f9bf76670496e5472611b3fbd87fbeaf99336725430a9909cb687"},{"url":"./working-test/vendor/README.md","sha256":"fac0ae3ddddea6b3e4b25877ff8994885e750b65085e87eaa7e3808e3fd83237"},{"url":"./working-test/vendor/caveat-0.ttf","sha256":"012f33f9814bf9614973983335c3a375fe267c094e7c09a02a276cd1dcd4180a"},{"url":"./working-test/vendor/caveat-1.ttf","sha256":"f4365d9874c1b64026aca48786cf835a5decf2c740c06de04dbb05ce8c93ff37"},{"url":"./working-test/vendor/caveat.css","sha256":"51379e1bf96c50d0ebabe82c65a8d426ba516e1c9d9fc6916a35dcdad2f55863"},{"url":"./working-test/vendor/exceljs-4.4.0.min.js","sha256":"7e49da68588e250dbb8bba190d2caa8ab3787cc0284bda1d8b2f805c4df742c9"},{"url":"./working-test/vendor/firebase-app-compat-10.8.0.js","sha256":"94842f6f47f9077e6eec909936bac5924ad95bca8db73425dd48715f47a9d5b6"},{"url":"./working-test/vendor/firebase-auth-compat-10.8.0.js","sha256":"3adf710ab8cffed4e8afc1e4368e636d8f97633409291c39f83500516526a524"},{"url":"./working-test/vendor/firebase-firestore-compat-10.8.0.js","sha256":"1b122566975332a8b7059e1b435df73122b6e4947b312360b518936be219b6fc"},{"url":"./working-test/vendor/firebase-storage-compat-10.8.0.js","sha256":"a93a20f09fd70fda9434c45abb0e386005148f843f31111488c9912c107dd7ba"},{"url":"./working-test/vendor/html2pdf-0.10.1.bundle.min.js","sha256":"85e6ee9ce246e3ae4424313f7e46a5ed860a28d757811de8dc9c43f306049d65"},{"url":"./working-test/vendor/html2pdf-LICENSE.txt","sha256":"8ad8643de802761474f3db9d44441ff9d46848a166ed27a8b721831c7a277459"},{"url":"./working-test/vendor/sources.json","sha256":"57ec8efe1d2e4f631388a0ef3fbf3a654e6fc2f160bcb3225d2a35c287813548"},{"url":"./working-test/build/18157755b4f876f3/admin-compact.js","sha256":"26cb774c12e8feb78042cc68e7a5de3582e4e7b012f5e7c551f02ae0d724cf31"},{"url":"./working-test/build/18157755b4f876f3/analytics-v2.js","sha256":"af3f3dfeba84508c872e0f9c6004bd07891a2a6e4f308dbcc6e34f210147554e"},{"url":"./working-test/build/18157755b4f876f3/anim-speeds.js","sha256":"c3cc783a2478097bbeef2e153b89615c2d0379da8ee54c8aae5fd0baff0ea7ae"},{"url":"./working-test/build/18157755b4f876f3/auto-backup.js","sha256":"161a0b64d27fbcf7412f13efc39b65f23b5b349579dfd1f72e8a2de731a7f4cd"},{"url":"./working-test/build/18157755b4f876f3/bug-events-view.js","sha256":"143a9ed91d71fd8573b172af5119094359addfc82fab4e7af3b6c247f78998c4"},{"url":"./working-test/build/18157755b4f876f3/bug-report-admin.js","sha256":"b882d5456f1c46b9ad2af131aa166034c116df11542b32e61d91410ed5bef8f6"},{"url":"./working-test/build/18157755b4f876f3/bug-report.js","sha256":"7dd8f45617f7a655b9d9590837f9b80a1760118d9ba2560e5e8c451e63d7b46a"},{"url":"./working-test/build/18157755b4f876f3/chat-bubble.js","sha256":"73d7a6d487a5ec2602b1c9047859d13c4fcbbb5acc6f91399e10c2ff10edc911"},{"url":"./working-test/build/18157755b4f876f3/chat-push.js","sha256":"1405fa0556599aa4daead28d16bcf39fb3121449c5e0052a19fa675e279bcb33"},{"url":"./working-test/build/18157755b4f876f3/chat-window.js","sha256":"c75d7fc6e8abe1e663f2394ed14138bdae4ff4cb374b2b8faa1b7d2c3b6ed8cf"},{"url":"./working-test/build/18157755b4f876f3/chat.js","sha256":"f10f82fae1f3b7a611722587502b7ca3fd7fba1fb1cc3e8cd10f280e7dcb1727"},{"url":"./working-test/build/18157755b4f876f3/closed-shift-duplicates.js","sha256":"8f49eecc63385ed402d789c811458e8a15dc400208c68d99b81f15e350b07155"},{"url":"./working-test/build/18157755b4f876f3/confirm-bridge.js","sha256":"c8649b01fe4060878492f0723080f0f41f88a0adce8a08b3c32bcbf2a99f588e"},{"url":"./working-test/build/18157755b4f876f3/core.js","sha256":"6c011c1ed162b3c252af915f969c2fe88545572e419e11885c67f5341f5a59b1"},{"url":"./working-test/build/18157755b4f876f3/debug-accounts.js","sha256":"8220eb90ded1e356956e3accb287e877a84eeaf9c01eddbfbaaae08935151f20"},{"url":"./working-test/build/18157755b4f876f3/direction-ui.js","sha256":"37b3629261ada041ad5f8c87c4433dea7a9e950efc0b28dfd430b8dfd217dc94"},{"url":"./working-test/build/18157755b4f876f3/fix-log-delete.js","sha256":"f1e5cd94d94a0187d96aa942e23aa22a79acd72d2491e3966022932d23003cd9"},{"url":"./working-test/build/18157755b4f876f3/gai-report-toggle.js","sha256":"584a1b9bfb8c3edd8229fe73be5db55788dc251c182b545c27a4cac1b9c1455a"},{"url":"./working-test/build/18157755b4f876f3/game-coins-v2.js","sha256":"fbde8942bf390a167401881ea92e8b9db058849e3dd13269a22b72f0d548eb3f"},{"url":"./working-test/build/18157755b4f876f3/global-interface-haptics.js","sha256":"f1b8613f85be1745740cecd2c7f57287a8408644a1109360972897ef8401578b"},{"url":"./working-test/build/18157755b4f876f3/history-recorder.js","sha256":"1dad9884259db090129ea186829163d27f0f3438e4ef5192eb431532938c2832"},{"url":"./working-test/build/18157755b4f876f3/line-card-layers.js","sha256":"b3049b4af37f4ec202fb4685b9008dd7fa290057df5c91717cdc4c60ad343ba0"},{"url":"./working-test/build/18157755b4f876f3/nav-sort.js","sha256":"f3dcd96edb1d4d7cdb73821b87f903ded07fcae820ad2c9616e3c8cbe533ddf3"},{"url":"./working-test/build/18157755b4f876f3/offline-feedback.js","sha256":"e1b849e3afc04b839e0115171fade2b2d9e7dec78d42e571d2970fbdc3b55641"},{"url":"./working-test/build/18157755b4f876f3/paper-viewer.js","sha256":"a28802451177ae85707105f6f0bacdb13578ab80dfbdbed3d03e2ca308daec86"},{"url":"./working-test/build/18157755b4f876f3/pretty-confirm.js","sha256":"0d86364a4b910c8610339e3be472d45c5c481b8be718f1e549d422f82267aa8f"},{"url":"./working-test/build/18157755b4f876f3/release-history.js","sha256":"a614a0a7e298b228e10b7cd8dec81048bb3a8da8187912eef2da1bc439bdd066"},{"url":"./working-test/build/18157755b4f876f3/reset-hold.js","sha256":"d63010604af9b1ddd7e127760893818c2c228ad5fa67a9743b92f63619dc4af7"},{"url":"./working-test/build/18157755b4f876f3/reset-settings.js","sha256":"45bd5eba801d2d67758dfac630657ce95666c83fd187d80b58349a450b507775"},{"url":"./working-test/build/18157755b4f876f3/road-arcade-core.js","sha256":"3a67b434412880843eb6bec89e33b0da2aa55940806d18787451fb20c72d0ae2"},{"url":"./working-test/build/18157755b4f876f3/road-arcade-runtime.js","sha256":"a46e9bb06ca605d3919bcd04b415d7c0ffd8b1623a7c92733d1a103d35a2e63a"},{"url":"./working-test/build/18157755b4f876f3/road-arcade-sound.js","sha256":"1f5bcf6a4fd378507b5586a6f476be2d347a5b2bebcbc7bb4ecd24a9b6e28d67"},{"url":"./working-test/build/18157755b4f876f3/road-arcade-ui.js","sha256":"531d9298e6eaea95dff64a7ab83a3326217164a76500dd0b40d4f24aaf982338"},{"url":"./working-test/build/18157755b4f876f3/road-jokes-v1.js","sha256":"a25b2e30bfd8a2c8c3bf9665b3c8aa3ec2768df99085b0df90ed637c155d1bfa"},{"url":"./working-test/build/18157755b4f876f3/road-season-effects-v1.js","sha256":"1447fe55145ad75200008647e0071d8b65d8bf9c9eaa2eef10a6a5b86f7e1592"},{"url":"./working-test/build/18157755b4f876f3/road-shop-v1.js","sha256":"37279a9991c2dff3a4434eae11ebb8974dde0b91c59bd28e105383b86345c821"},{"url":"./working-test/build/18157755b4f876f3/settings-hub.js","sha256":"2dc9114447d2ebcfe4f0b1ee9927fac170a1c70e83449229329ae74ef5592bcd"},{"url":"./working-test/build/18157755b4f876f3/ticker-name.js","sha256":"308ff8e775bda5af26787b4707f8340d5e0f84002314ab979224c8a247e4f9bc"},{"url":"./working-test/build/18157755b4f876f3/trip-analytics.js","sha256":"2d16315e037c948907a52fa579f159f2dc67412a2221c72ac33ba55e07d1a35b"},{"url":"./working-test/build/18157755b4f876f3/undo-redo.js","sha256":"c0873d7ca2c84411ebdf963d69b300d1e6b88413e895e9ee93991e6a48854218"},{"url":"./working-test/build/18157755b4f876f3/working-test-release.js","sha256":"c3ebe8567cfe2f857fee0bcba8d5f0d4a2b2204d3c47cb9b18805d33cb2a6dbf"}];
const BASE = new URL('./', self.location.href);
const PAGE = new URL('index-working-test.html', BASE).href;
// Лёгкий файл номера версии (version.json): его service worker НЕ кэширует и
// не перехватывает — страница всегда читает его по сети в обход кэша.
const VERSION_FILE = new URL('version.json', BASE).href;
const ALLOWED = new Set(RECORDS.map(r => new URL(r.url, BASE).href));
const COMPLETE = new URL('working-test/.complete-' + VERSION, BASE).href;
// Навигация (запрос самой страницы) всегда идёт на сервер первым делом:
// network-first. Кэш используется только как запасной вариант офлайн. Так
// зависший клиент сразу получает свежий index со ссылками на новую сборку,
// а не вечную старую страницу из кэша.
const respondNetworkFirst = async request => {
  try {
    const response = await fetch(new Request(request,{cache:'reload',credentials:'same-origin'}));
    if (response.ok) {
      const url = new URL(request.url);
      const isPage = url.pathname === new URL(PAGE).pathname;
      if (isPage) {
        const record = RECORDS.find(r=>new URL(r.url,BASE).href===PAGE);
        if (record && await hash(await response.clone().arrayBuffer()) === record.sha256) {
          const cache = await caches.open(CACHE);
          await cache.put(PAGE,response.clone());
        }
      }
      return response;
    }
  } catch (_) {/* сеть недоступна — отдаём сохранённую копию ниже */}
  const cache = await caches.open(CACHE);
  const cached = await cache.match(PAGE);
  if (cached) return cached;
  return new Response('Нет соединения и сохранённой копии страницы. Подключитесь к сети и откройте приложение заново.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8'}});
};
let completedFiles=0;
async function publishProgress(){
  const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
  for(const client of windows){if(new URL(client.url).pathname===new URL(PAGE).pathname)client.postMessage({type:'WORKING_TEST_PWA_PROGRESS',version:VERSION,completed:completedFiles,total:RECORDS.length});}
}
const hash = async buffer => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),b=>b.toString(16).padStart(2,'0')).join('');
// One hanging download on a mobile network must never block installation for
// good: each attempt has a timeout, three attempts with a growing pause, and
// an overall install deadline guarantees a clear failure instead of a stall.
const FETCH_TIMEOUT = 30000;
const FETCH_ATTEMPTS = 3;
const INSTALL_DEADLINE = 240000;
const fetchWithTimeout = async url => {
  let lastError;
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
    try {
      const response = await fetch(url, {cache:'reload',credentials:'same-origin',signal:controller.signal});
      if (!response.ok || response.type === 'opaque') {
        throw Error('Cannot cache '+url+' (HTTP '+(response.status||'?')+')');
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < FETCH_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || Error('Cannot fetch '+url);
};

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  const deadlineAt = Date.now() + INSTALL_DEADLINE;
  let deadlineTimer;
  const deadline = new Promise((resolve, reject) => {
    deadlineTimer = setTimeout(() => reject(Error('Install deadline exceeded: '+VERSION)), INSTALL_DEADLINE);
  });
  try {
    // Limit parallel requests on phones. A partial install must never replace the last working app.
    const work = (async () => {
      let next = 0;
      const results = await Promise.allSettled(Array.from({length:4}, async () => {
        while (next < RECORDS.length) {
          if (Date.now() >= deadlineAt) throw Error('Install deadline exceeded: '+VERSION);
          const record = RECORDS[next++], url = new URL(record.url, BASE).href;
          const response = await fetchWithTimeout(url);
          // response.ok/opaque already checked inside fetchWithTimeout; keep the SHA-256 check.
          if (await hash(await response.clone().arrayBuffer()) !== record.sha256) throw Error('Release mismatch: '+url);
          await cache.put(url,response);completedFiles++;await publishProgress().catch(()=>{});
        }
      }));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
      await cache.put(COMPLETE,new Response(VERSION));
      // Автоматическое обновление (решение владельца 23.11.2026): новый
      // воркер активируется СРАЗУ после полной загрузки и SHA-проверки всех
      // файлов. Никакого ожидания разрешения — страница перезагрузится по
      // controllerchange, не прерывая активный ввод.
      await self.skipWaiting();
    })();
    // The whole installation must finish within the deadline: a stalled network
    // fails with a clear error instead of hanging forever. The timer is cleared
    // as soon as the install work succeeds.
    await Promise.race([work, deadline]);
    work.catch(() => {});
    clearTimeout(deadlineTimer);
  } catch (error) {
    clearTimeout(deadlineTimer);
    await caches.delete(CACHE);
    throw error;
  }
})()));

self.addEventListener('activate', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  if (!await cache.match(COMPLETE)) throw Error('Incomplete test release');
  // activate сразу забирает окна: страница по controllerchange показывает
  // оверлей и перезагружается. (Основной путь — skipWaiting в install.)
  await self.clients.claim();
})()));

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== BASE.origin) return; // Firebase/Auth/Storage/MAX keep their existing protocols.
  // version.json всегда идёт мимо кэша service worker: страница проверяет
  // номер версии по сети, иначе клиент вечно видит старую версию.
  if (url.href === VERSION_FILE) return;
  const isPage = url.pathname === new URL(PAGE).pathname;
  // Навигационный запрос страницы: network-first (свежий index со ссылками на
  // новую сборку), сохранённая копия — только запасной вариант офлайн.
  if (event.request.mode === 'navigate' && isPage) {
    event.respondWith(respondNetworkFirst(event.request));
    return;
  }
  const key = isPage ? PAGE : url.href;
  if (!ALLOWED.has(key)) return; // In particular: index.html and all other pages are outside this cache.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(key);
    if (cached) return cached;
    // Recovery from eviction verifies the exact release; never mix old HTML with new code.
    const response = await fetch(new Request(key,{cache:'reload',credentials:'same-origin'}));
    const record = RECORDS.find(r=>new URL(r.url,BASE).href===key);
    if (!response.ok || await hash(await response.clone().arrayBuffer()) !== record.sha256) {
      return new Response('Файлы обновляются. Подключитесь к сети и откройте приложение заново.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8'}});
    }
    await cache.put(key,response.clone());
    return response;
  })());
});

// Push-уведомление чата (Web Push + VAPID, без Firebase). Тело приходит от
// сервера: {title, body, tag, url}. Показываем системное уведомление; нажатие
// обрабатывает notificationclick ниже.
//
// Значок уведомления — ОДИН (решение владельца 05.12.2026).
//
// Android и так рисует слева значок приложения из манифеста (красный самосвал).
// Поле icon добавляло ВТОРУЮ такую же картинку справа — она дублировала первую
// и просто занимала место. Поэтому icon не задаём вовсе.
//
// badge — маленький значок в строке состояния/шапке телефона. Android оставляет
// от него только альфа-канал и красит всё в белый, поэтому туда годится
// ИСКЛЮЧИТЕЛЬНО белый силуэт на прозрачном фоне. Если подсунуть цветной PNG
// (раньше здесь стоял icon-192.png), Android превращает его в сплошной белый
// квадрат.
const PUSH_BADGE = './working-test/icons/icon-monochrome-192.png';
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (error) { data = {}; }
  const options = {
    body: data && data.body ? String(data.body) : 'Новое сообщение в чате',
    tag: data && data.tag ? String(data.tag) : 'chat',
    badge: PUSH_BADGE,
    data: { url: data && data.url ? String(data.url) : './index-working-test.html#chat' }
  };
  event.waitUntil(self.registration.showNotification(data && data.title ? String(data.title) : 'Чат', options));
});

// Браузер сам перевыпустил подписку (Chrome на Android делает это при сбросе
// push-токена, обновлении профиля, восстановлении данных). Старый endpoint уже
// мёртв: сервер получит на него 410 и удалит подписку, а телефон продолжит
// показывать «уведомления включены» и молчать. Поэтому новую подписку сразу
// отдаём открытым окнам приложения — они зарегистрируют её на сервере. Если
// окон нет, это сделает ближайшее открытие приложения (chat-push.js
// регистрирует подписку при каждом открытии вкладки).
self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    try {
      const old = event.oldSubscription;
      const key = old && old.options && old.options.applicationServerKey;
      const subscription = event.newSubscription || (key
        ? await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
        : null);
      if (!subscription) return;
      const body = typeof subscription.toJSON === 'function' ? subscription.toJSON() : subscription;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) client.postMessage({ type: 'chat-push-resubscribe', subscription: body });
    } catch (error) { /* подписку восстановит следующее открытие приложения */ }
  })());
});

// Нажатие на уведомление: закрыть его, найти уже открытое окно приложения и
// попросить его перейти по адресу уведомления; иначе открыть приложение заново.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const address = (event.notification.data && event.notification.data.url) || './index-working-test.html#chat';
  const target = new URL(address, self.registration.scope);
  // Куда ведёт нажатие, решает адрес уведомления (жалобы №7–8, 04.12.2026):
  // «#bugs=bug_…» — карточка жалобы, «#chat» — чат. Раньше любое уведомление
  // просило открыть чат, и push о жалобе уводил не туда.
  //
  // Жалоба №16 (04.12.2026): адрес «#admin» от старого сервера тоже уводил в
  // чат — под «не чат» подразумевался чат. Теперь всё, что не «#chat»,
  // открывается своим адресом: приложение само разберёт hash.
  const bug = /^#bugs(?:=([A-Za-z0-9_-]+))?$/.exec(target.hash || '');
  const message = bug
    ? { type: 'open-bugs', reportId: bug[1] || '' }
    : (target.hash === '' || target.hash === '#chat')
      ? { type: 'open-chat' }
      : { type: 'open-url', hash: target.hash };
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      let current = null;
      try { current = new URL(client.url); } catch (error) { current = null; }
      if (current && current.pathname === target.pathname) {
        try { await client.focus(); } catch (error) { /* окно могло закрыться */ }
        client.postMessage(message);
        return;
      }
    }
    await self.clients.openWindow(target.href);
  })());
});

self.addEventListener('message', event => {
  const type = event.data?.type, port = event.ports?.[0];
  // Просьба открыть чат: сервис-воркер сам вкладки не переключает, он передаёт
  // её всем окнам приложения (реакция — features/chat.js).
  if (type === 'open-chat') {
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) client.postMessage({ type: 'open-chat' });
    })());
    return;
  }
  if(type==='WORKING_TEST_PWA_PRUNE'){
    event.waitUntil((async()=>{
      const keys=(await caches.keys()).filter(key=>key.startsWith(PREFIX)&&key!==CACHE);
      // Keep three older app shells (rule: last 3 releases stay available) for
      // existing windows and recovery.
      for(const key of keys.slice(0,-3))await caches.delete(key);
    })());return;
  }
  if (!port || (type !== 'WORKING_TEST_PWA_STATUS' && type !== 'WORKING_TEST_PWA_APPLY')) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const complete = !!await cache.match(COMPLETE);
    if (type === 'WORKING_TEST_PWA_STATUS') {
      port.postMessage({type:'WORKING_TEST_PWA_STATUS',version:VERSION,complete,completed:complete?RECORDS.length:completedFiles,total:RECORDS.length});
      return;
    }
    // APPLY остаётся для страницы восстановления update-working-test.html.
    // Основной путь автоматический: skipWaiting вызывается в install сразу
    // после SHA-проверки всех файлов.
    const accepted = complete && event.data?.version === VERSION;
    port.postMessage({type:'WORKING_TEST_PWA_APPLY',version:VERSION,accepted});
    // Do not keep the APPLY message event pending on activation itself.
    if (accepted) void self.skipWaiting();
  })());
});
