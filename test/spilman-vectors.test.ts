/**
 * Every published test vector of the Offline Spilman channel draft
 * (cashubtc/nuts PR #296 @ 0b88306, docs/spec/nut-xx-spilman-tests-0b88306.md),
 * each test named after its vector.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { SigAll, blindMessage, deriveKeysetId, hash_e, pointFromHex, verifyDLEQProof_reblind } from '@cashu/cashu-ts';
import { numberToBytesBE } from '@noble/curves/utils.js';
import {
  AmountRules,
  SpilmanChannel,
  computeChannelId,
  deriveChannelSecret,
  encodeChannelParamsTlv,
  keysetAmounts,
  outputBlindingFactor,
  outputNonce,
  outputTweak,
  parseChannelParams,
  pubkeyOf,
  stage1Scalar,
  stage2Blind,
  stage2Ephemeral,
  stage2SecretKey,
  tweakPubkey,
  tweakedSecretKey,
  type ChannelParams,
  type KeysetInfo,
} from '../src/lib/spilman/index.ts';

// ---------------------------------------------------------------- fixtures

const ALICE_SK = '0000000000000000000000000000000000000000000000000000000000000001';
const CHARLIE_SK = '0000000000000000000000000000000000000000000000000000000000000002';
const ALICE_PK = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const CHARLIE_PK = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const CHANNEL_SECRET = 'acfc96a584e645524b017b75cfe0770c3b8dc2ba4f9cef6d99f2cb7bcee691cf';
const CHANNEL_ID = '22d8063ac8592223c0cb20d9da883787382db861569c0aa84f664ae75c641781';
const KEYSET_ID = '01fd5a9250eb619ce33b33bf6e752634a5a8ca4bb629c6b48a99db9c94d09d310d';

/** "Shared Deterministic V2 Mint Fixture". */
const KEYS: Record<string, string> = Object.fromEntries(
  `1=025940fded404beb21b53e2bdf8126c988b98389c7356e0b18102231999580a36c
2=02fd58fdb8a8939ab38e9ba3352167cdee914c71a3e20bdaa7df127ded477703ff
4=02a9bb3e42b765ce432a1e02bd3e5189b069416a4dd17b92a60b42335854269f60
8=02c5135a0793aebc1dde718788916fd2f763e8fa95ead4d211eacb965baeca6ae3
16=0356f90096d7bc3b34a002e5b057ddb7a44be6d6a21b1863aeb152ed248b6a03c4
32=02cfd62a904934c12c9418c0a1c729b57552ced0f2d3402064e1b3ecd60f76d912
64=03500bfa755ca5b8e97b88719de7bdd5cea3bb0fd25ce0f50e9dc7b47e19a297c6
128=0324a535f92e82a5a04b014d742e95a16b85fcf4318e5f792a6a01a87d29c7b048
256=02fd6baf9d791d5683c6801d5a9898dbed87c87f13520f5296a2e32a511f905296
512=039a25cccd5849f121ea38abd4252a78175223f91985399c7979a9c1169cf0c403
1024=03a35bd4f4bb07a470230a981960f9fb33acaa5523b6d28217d3d7cf4a14250cc8
2048=03ed874ebb9708b6d35d1f06864f19ce319efaf45543e1e8a7ab1cc27e4abab0c5
4096=032775aa538bb6252ec759b2ca6916ce400bc1f0bc2d24728cdcb7ca90fc08b946
8192=03a493c8d8c653c7bb12e0e7812b463086581537c52901b4eeb4b140470da1b323
16384=02b1aa5a46658beead8c75ffaad088f6f6b4f01525ad08eaa88d64091e3ef3878a
32768=023dc4f1fb0c22e85c10c53dbed19e8487b66b30d1b1abdf055df918f958afb096
65536=032ae7371305dcc9ad5b8749874ab8417d5d1685d91cf2f3dd38fe08f88ee34bd1
131072=030344a937f02e50dbd41a460ed65e44aa3ea94749f82d7217e26c124470749792
262144=02e902875fb29e9cef027c5f27de895b86a967684f5ad84d321fb6ad68df6087ae
524288=02adc12a3ab59b4dd077a1e7c2ddabb2c157315bd992d7bbc8d17eabdf5e351c52
1048576=035305b99c4861dc967f084d728b32c28418a52d2b731a96e958ae6079f09b5083
2097152=029d4ce4c99ca0c40f8e3086343b08df07b58f301b4695b5ab8cea7e16de36be94
4194304=03271e1cf5b9aa0d246ecc402bab0017e8bf55bd6e99045b85c0ed684bec119c3b
8388608=02d1567e5866e88bf846aee7cfb7f0219f201dd30656ed89b484d956eaa280e4e9
16777216=03edbbcea0f37e3c11113fcb1d1da120c1bc771fa1e98b8477639f5d7baad8daee
33554432=031bc3a038bb294887340ba8c7dbf520069ac1a7fc60fd67e32d248634f9b477ed
67108864=0209b736cd34ccb545bc2a9a7cb79e47fe575e2409ee9f8571dc2e776411893c70
134217728=024cd0e494ee09931b6fb860571b8dedf456c2c6928bd91b88fbd0d02105efea32
268435456=03a636f035481eb006825fed06c597d23a63db42e9068ad809d793f7ed2ab3ad8c
536870912=03e69698e1242cb31e26e447a56c19a0abfcaabc96e8e31138099d0e754cb06108
1073741824=021f8dbe172cc14b48654ce9a3b26c8945ce78e3071a3e472111267de7a674cf46
2147483648=022d410dc2dd4a4e14e4deda462afd1dd7a61a0a2a9f2d3b92b8c7b091bfd45598`
    .split('\n')
    .map((l) => l.split('=') as [string, string]),
);
const KEYSET: KeysetInfo = { id: KEYSET_ID, unit: 'sat', input_fee_ppk: 0, keys: KEYS, active: true };

const PARAMS: ChannelParams = {
  mint: 'https://vector-mint.example',
  unit: 'sat',
  capacity: 100,
  funding_token_amount: 100,
  keyset_id: KEYSET_ID,
  input_fee_ppk: 0,
  maximum_amount_for_one_output: 64,
  sender_pubkey: ALICE_PK,
  receiver_pubkey: CHARLIE_PK,
  setup_timestamp: 1700000000,
  expiry_timestamp: 1800000000,
};

const secretBytes = hexToBytes(CHANNEL_SECRET);
const channel = new SpilmanChannel(PARAMS, secretBytes, KEYSET);
const N = secp256k1.Point.CURVE().n;

describe('NUT-XX test vectors', () => {
  it('shared deterministic V2 mint fixture: keyset id matches its keys', () => {
    assert.equal(deriveKeysetId(KEYS, { unit: 'sat', input_fee_ppk: 0, versionByte: 1 }), KEYSET_ID);
  });

  it('spilman-test-vector-channel-secret-hkdf', () => {
    assert.equal(pubkeyOf(ALICE_SK), ALICE_PK);
    assert.equal(pubkeyOf(CHARLIE_SK), CHARLIE_PK);
    const shared = secp256k1.getSharedSecret(hexToBytes(ALICE_SK), hexToBytes(CHARLIE_PK), true);
    assert.equal(bytesToHex(shared), '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5');
    assert.equal(bytesToHex(sha256(shared)), 'b1c9938f01121e159887ac2c8d393a22e4476ff8212de13fe1939de2a236f0a7');
    assert.equal(bytesToHex(deriveChannelSecret(ALICE_SK, CHARLIE_PK)), CHANNEL_SECRET);
    assert.equal(bytesToHex(deriveChannelSecret(CHARLIE_SK, ALICE_PK)), CHANNEL_SECRET, 'Charlie derives the same secret');
  });

  it('spilman-test-vector-channel-id-keysetv2', () => {
    const records: [number, string][] = [
      [0, '01'],
      [2, '68747470733a2f2f766563746f722d6d696e742e6578616d706c65'],
      [4, '736174'],
      [6, '64'],
      [8, '64'],
      [10, KEYSET_ID],
      [12, ''],
      [14, '40'],
      [16, ALICE_PK],
      [18, CHARLIE_PK],
      [20, '6553f100'],
      [22, '6b49d200'],
      [24, CHANNEL_SECRET],
    ];
    const fromRecords = records.map(([t, v]) => bytesToHex(Uint8Array.of(t, v.length / 2)) + v).join('');
    const stream =
      '000101021b68747470733a2f2f766563746f722d6d696e742e6578616d706c6504037361740601640801640a2101fd5a9250eb619ce33b33bf6e752634a5a8ca4bb629c6b48a99db9c94d09d310d0c000e014010210279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798122102c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee514046553f10016046b49d2001820acfc96a584e645524b017b75cfe0770c3b8dc2ba4f9cef6d99f2cb7bcee691cf';
    assert.equal(fromRecords, stream, 'the listed records make the listed stream');
    assert.equal(bytesToHex(encodeChannelParamsTlv(PARAMS, secretBytes)), stream);
    assert.equal(computeChannelId(PARAMS, secretBytes), CHANNEL_ID);
    assert.equal(channel.channelId, CHANNEL_ID);
    // Built from Alice's or Charlie's key, the channel is the same one.
    assert.equal(SpilmanChannel.fromSecretKey(PARAMS, ALICE_SK, KEYSET, 'sender').channelId, CHANNEL_ID);
    assert.equal(SpilmanChannel.fromSecretKey(PARAMS, CHARLIE_SK, KEYSET, 'receiver').channelId, CHANNEL_ID);
    // And as JSON, through the parser (an explicit "ordinary" mode is accepted and dropped).
    const parsed = parseChannelParams(JSON.parse(JSON.stringify({ ...PARAMS, commitment_mode: 'ordinary' })));
    assert.equal(computeChannelId(parsed, secretBytes), CHANNEL_ID);
  });

  it('spilman-test-vector-channel-id-keysetv2-mint-trailing-slash', () => {
    const p = { ...PARAMS, mint: 'https://vector-mint.example/' };
    assert.equal(
      bytesToHex(encodeChannelParamsTlv(p, secretBytes)),
      bytesToHex(encodeChannelParamsTlv(PARAMS, secretBytes)),
    );
    assert.equal(computeChannelId(p, secretBytes), CHANNEL_ID);
  });

  it('spilman-test-vector-output-nonce-and-blinding-keysetv2', () => {
    const nonceMessage = `${CHANNEL_ID}|funding|64|nonce|0`;
    assert.equal(bytesToHex(hmac(sha256, secretBytes, utf8ToBytes(nonceMessage))), '872b3ae7294249e7bb7a5351623b3a8a400820f5af294cf7f74888eb55a22273');
    assert.equal(outputNonce(secretBytes, CHANNEL_ID, 'funding', 64, 0), '872b3ae7294249e7bb7a5351623b3a8a400820f5af294cf7f74888eb55a22273');
    const blindingMessage = `${CHANNEL_ID}|funding|64|blinding|0`;
    assert.equal(bytesToHex(hmac(sha256, secretBytes, utf8ToBytes(blindingMessage))), '9f395ca331cf075dd3a651037a088b99a76c60a3e49ecda22905e5eff7f92f18');
    assert.equal(outputBlindingFactor(secretBytes, CHANNEL_ID, 'funding', 64, 0), 0x9f395ca331cf075dd3a651037a088b99a76c60a3e49ecda22905e5eff7f92f18n);
    assert.equal(channel.fundingOutputs().map((o) => o.amount).join(','), '4,32,64', 'the 100-sat funding token is 64 + 32 + 4');
  });

  it('spilman-test-vector-amount-selection-keysetv2', () => {
    assert.deepEqual(new AmountRules(keysetAmounts(KEYS), 64, 0).select(100), [64, 32, 4]);
  });

  it('spilman-test-vector-amount-selection-keysetv2-max32', () => {
    assert.deepEqual(new AmountRules(keysetAmounts(KEYS), 32, 0).select(100), [32, 32, 32, 4]);
  });

  it('spilman-test-vector-stage1-key-tweaks-keysetv2', () => {
    const cases = [
      ['sender_stage1', ALICE_PK, ALICE_SK, 'c91d056874abe1711778d9674158b43b42ac6754e58072431627ef8dce944218', '025032d5e99037ddabf57564ebd03e79994bd86d77f47302ca81eca7e8555dd80b', channel.stage1.sender],
      ['receiver_stage1', CHARLIE_PK, CHARLIE_SK, '983b646d09e66356f4a1fd6d5f8189c0a59a4412db772e5a13dca08804d01ff6', '035ab3f5c8bfd229dfddf3d6bd0f4c6a7470c43f3c864f8e4121d6ac86a16e43e4', channel.stage1.receiver],
      ['sender_stage1_refund', ALICE_PK, ALICE_SK, '67def3cde1286293b89db06d5797741c4cbb89a7dd5deb43aca30dfb2c1f6f11', '0262059f95d1ac59f34a29f9e9d5c26b414e1921b0b76d5f162b54d67d0540a72d', channel.stage1.refund],
    ] as const;
    for (const [ctx, pk, sk, scalar, blinded, fromChannel] of cases) {
      const message = `Cashu_Spilman_stage1_key_tweak_v1${CHANNEL_ID}|${ctx}`;
      assert.equal(bytesToHex(hmac(sha256, secretBytes, utf8ToBytes(message))), scalar, `${ctx} message`);
      const s = stage1Scalar(secretBytes, CHANNEL_ID, ctx);
      assert.equal(s.toString(16).padStart(64, '0'), scalar, ctx);
      assert.equal(tweakPubkey(pk, s), blinded, ctx);
      assert.equal(fromChannel, blinded, ctx);
      // The blinded secret key signs for the blinded pubkey.
      assert.equal(pubkeyOf(tweakedSecretKey(sk, s, blinded)), blinded, `${ctx} secret key`);
    }
    assert.equal(pubkeyOf(channel.stage1SecretKey('sender', ALICE_SK)), channel.stage1.sender);
    assert.equal(pubkeyOf(channel.stage1SecretKey('receiver', CHARLIE_SK)), channel.stage1.receiver);
    assert.equal(pubkeyOf(channel.stage1SecretKey('refund', ALICE_SK)), channel.stage1.refund);
    assert.notEqual(channel.stage1.refund, channel.stage1.sender, 'refund and data keys differ');
  });

  it('spilman-test-vector-funding-outputs-keysetv2', () => {
    const tags = (nonce: string) =>
      `["P2PK",{"data":"025032d5e99037ddabf57564ebd03e79994bd86d77f47302ca81eca7e8555dd80b","nonce":"${nonce}","tags":[["pubkeys","035ab3f5c8bfd229dfddf3d6bd0f4c6a7470c43f3c864f8e4121d6ac86a16e43e4"],["locktime","1800000000"],["n_sigs","2"],["refund","0262059f95d1ac59f34a29f9e9d5c26b414e1921b0b76d5f162b54d67d0540a72d"],["n_sigs_refund","1"],["sigflag","SIG_ALL"]]}]`;
    const expected = [
      [4, 'cd4bfbda7d1d630ba93d4027eb37fcde4cdcf886809b4a1d38af6b26dc5fdf67', '08333c12d6cacac3bb9b53ac724d9cc53ee2bead9b8380353335916a7094f9a0', '03d3c8c76a78f1cdb3cdb4a392f77afe1d9a4f19e1681afcffe7cc013ac20d8873'],
      [32, '7f3dd5bc167eb0a52c0a8fc3a02aacd79520ae5d825974dfb25cc913d21a0955', '47f8a37dba6dd9962f324aa46071f75ee290bae336ef341fc9e10ab7b7ac4a2d', '02b852b64fd1fcdd6c8e8aa0bd4609ab2925d9dc588b2a883123c7ab27d1a54503'],
      [64, '872b3ae7294249e7bb7a5351623b3a8a400820f5af294cf7f74888eb55a22273', '9f395ca331cf075dd3a651037a088b99a76c60a3e49ecda22905e5eff7f92f18', '02ecc9ac363e78600d4b4dc84908d899e7c7eba9f5b93aa5c5d3bf5d7548319b50'],
    ] as const;
    const outs = channel.fundingOutputs();
    assert.equal(outs.length, 3);
    outs.forEach((o, i) => {
      const [amount, nonce, r, B_] = expected[i]!;
      assert.equal(o.amount, amount);
      assert.equal(o.index, 0);
      assert.equal(o.nonce, nonce);
      assert.equal(o.secret, tags(nonce));
      assert.equal(o.blindingFactor.toString(16).padStart(64, '0'), r);
      assert.equal(o.B_, B_);
      assert.equal(channel.blindedMessage(o).id, KEYSET_ID);
    });
  });

  it('spilman-test-vector-stage2-p2bk-keysetv2', () => {
    const cases = [
      ['receiver_stage2', CHARLIE_PK, CHARLIE_SK, 'd79f3c31c57af70666f5027c50a9937b62f0473fdb7ca9af9ae9f5a37d61d44c', '0340c8ee89ad2f338ea2d6500527e1c9ffd97557567d3a4748ffa6961ec2d77e20', 'eb9412b52bcc6054eb9390f8ddb674bd8e9a1cc77c596f7b99c16a6e8c796d37', '951b4a015a54c64120953f11d2084b3bbd505db9b7e3c0f1e07516ab7115cc77', '027d9a5bc962b7c0dbb6032556d6575707e02e5133e9fc6cb8c4c79a9163e02219'],
      ['sender_stage2', ALICE_PK, ALICE_SK, 'bce31ccf7f2e3ccd4f3d56101dccf0b9f66bb8802f0d9771a6eeeec9ccad6903', '0227f12894d245777fbc258e8a1fc36a8af80d1bca020b3effdd3ed9b4edf9175f', '27f12894d245777fbc258e8a1fc36a8af80d1bca020b3effdd3ed9b4edf9175f', '612685c011c734555acc7632212d783178aadb09f5a169ffb4df1dd6ec2f2910', '02f04dbe714c4e574b656448843c816516674ed63ff4bda3970e8df7a203892abf'],
    ] as const;
    for (const [ctx, pk, sk, eHex, E, zx, scalar, blinded] of cases) {
      const e = stage2Ephemeral(secretBytes, CHANNEL_ID, ctx, 32, 0);
      assert.equal(bytesToHex(e), eHex, ctx);
      // Independent NUT-28 recomputation of the intermediate values.
      const Zx = secp256k1.Point.fromHex(pk).multiply(BigInt('0x' + eHex)).toBytes(true).slice(1);
      assert.equal(bytesToHex(Zx), zx, `${ctx} Zx (sender side, x(eP))`);
      const ZxRecv = secp256k1.Point.fromHex(E).multiply(BigInt('0x' + sk)).toBytes(true).slice(1);
      assert.equal(bytesToHex(ZxRecv), zx, `${ctx} Zx (receiver side, x(pE))`);
      const r = sha256(concatBytes(utf8ToBytes('Cashu_P2BK_v1'), Zx, Uint8Array.of(0)));
      assert.equal(bytesToHex(r), scalar, `${ctx} tweak`);
      assert.ok(BigInt('0x' + scalar) < N);
      // The module's derivation.
      const out = stage2Blind(pk, e);
      assert.equal(out.E, E, `${ctx} p2pk_e`);
      assert.equal(out.pubkey, blinded, `${ctx} blinded pubkey`);
      assert.equal(pubkeyOf(stage2SecretKey(sk, E, blinded)), blinded, `${ctx}: the recipient derives the matching key`);
      const o = channel.output(ctx === 'receiver_stage2' ? 'receiver' : 'sender', 32, 0);
      assert.equal(o.pubkey, blinded);
      assert.equal(o.p2pk_e, E);
    }
  });

  it('spilman-test-vector-commitment-outputs-keysetv2', () => {
    const expected = [
      ['receiver', 2, '["P2PK",{"data":"0395499a0b6977b755bd762b394dfea023e6829449989209b852e2baef3d5acc04","nonce":"e7cd816bb2de9369901c3d058915cb08e64141df5fed1e7f816591463680ca29","tags":[]}]', '03f83f09c1b594b8c959865ac9187bc84794867cf1f1f6d5f23e9fe39b5cc62823', '997f96b9970fbbdfb5ad707a0678aca7f852234019a4ebfce78b03a5d5534005', '02edb30c85ffdf26a839211cb8fdb6e66a2683b63d3a219c18cda91a06ec6a8bf2'],
      ['sender', 2, '["P2PK",{"data":"030b30774438c74441f23c2ac465d417bcd8ea843540e4e2966347b314d6a426dc","nonce":"1c2ea5c4c211ca037ccd134f0fa4feeb52751c73f4cfcbe25fd04a9a12881436","tags":[]}]', '03060bb9b3f46ec85a8c3e2c6b9eb4aa4d342fb77f12a4bbf5f20d601630faf9eb', '4cce8c264871220521a6ca7fa0e61e4af38348629d205e984228d378ae5fdc6a', '02432306a375dabf1d699278ad5ed5e7a0659c6b1ec7dd2fb924c86534a6cb534b'],
      ['receiver', 16, '["P2PK",{"data":"03968acd8b22c3da2f7dfd82418ae566dd4f832d96992f9ccbd9f698c1bf07c0ba","nonce":"82a7afe482d3bacc1f8cc2c6d05445ee2ecec26499698c2934b3685beb363080","tags":[]}]', '033fcbf07fdeeafc79176cfa5b3084775c55d7a4244413b13519b53b7ebcc87983', '8db1bc3dbd5b32a51d99d6ba0e91aaf9df2449aa27b70e12b3a8b065db409c44', '03a19de7bde70cd3da6da9c0249c8a4cd4240a20717e7144852c861b8290e9e4c7'],
      ['sender', 16, '["P2PK",{"data":"03f9c0f1e4a8c06d8210786dcbcb2f476953d523406eed124bb6c64d2654e81c4e","nonce":"20790520e7ff1e36a0150443664111fee2496cc07632464387ae3ff6735ea80c","tags":[]}]', '026b9a9bfd5f6f1720eb96a808d7937bf49ada33fc067cb751ab8bbe400ea37e3b', '749bf464cf293c7d9fc181894e946498587251d6a39c6e4242bac03c715ec237', '02f8b5fc29575571508b6d0e503da0c4f298dc71098fb8d28c0f27fe82ae8e8a5a'],
      ['receiver', 32, '["P2PK",{"data":"027d9a5bc962b7c0dbb6032556d6575707e02e5133e9fc6cb8c4c79a9163e02219","nonce":"3de4b352b152e9f42a0bf1a80a2074c808022b85423839ceb962fc163ab5ccb1","tags":[]}]', '0340c8ee89ad2f338ea2d6500527e1c9ffd97557567d3a4748ffa6961ec2d77e20', '645c826ab04b1d7270f10d7c403c3ba8eea43252484ce9f0342720de35d75674', '03f0aad58d35ce66a5079fe9d24ff8862a04d7ffdcd6683773e80a67f6f2e461e0'],
      ['sender', 32, '["P2PK",{"data":"02f04dbe714c4e574b656448843c816516674ed63ff4bda3970e8df7a203892abf","nonce":"097a16413a89691abc4c196437b6d174a5b737d9e59d9e53d19e35e1e934e7d3","tags":[]}]', '0227f12894d245777fbc258e8a1fc36a8af80d1bca020b3effdd3ed9b4edf9175f', 'c68c1540afdd821f401c6163965ce3e45f7275c1485f6351529466b2bec19179', '0259f0b01c35e6331d95d25c0e45845fb03189964dc20a35bc6a90023a8c8aa71b'],
    ] as const;
    const a = channel.allocation(50);
    assert.deepEqual([a.receiver, a.sender, a.stage1Fee], [50, 50, 0]);
    const outs = channel.commitmentOutputs(50);
    assert.equal(outs.map((o) => `${o.context}:${o.amount}`).join(', '), 'receiver:2, sender:2, receiver:16, sender:16, receiver:32, sender:32');
    outs.forEach((o, i) => {
      const [ctx, amount, secret, E, r, B_] = expected[i]!;
      assert.equal(o.context, ctx);
      assert.equal(o.amount, amount);
      assert.equal(o.index, 0);
      assert.equal(o.secret, secret);
      assert.equal(o.p2pk_e, E);
      assert.equal(o.blindingFactor.toString(16).padStart(64, '0'), r);
      assert.equal(o.B_, B_);
      assert.equal(blindMessage(utf8ToBytes(secret), BigInt('0x' + r)).B_.toHex(true), B_, 'B_ = hash_to_curve(secret) + rG');
    });
  });

  it('spilman-test-vector-sig-all-keysetv2', () => {
    const funding = channel.fundingOutputs().map((o, i) => ({
      secret: o.secret,
      C: ['0320e3aaf985b86ecee63a5e758c09fdea742467794e76a546e5115b08671e678e', '03e89934e5d9246f259e4acea8deb61ac9788849857d1c92cba5f5c68b4599209e', '0389162c83564dde12f6296de5cc586eb31cf2ce57b77f57e5a278330158508833'][i]!,
    }));
    const outputs = [
      '2|02edb30c85ffdf26a839211cb8fdb6e66a2683b63d3a219c18cda91a06ec6a8bf2',
      '2|02432306a375dabf1d699278ad5ed5e7a0659c6b1ec7dd2fb924c86534a6cb534b',
      '16|03a19de7bde70cd3da6da9c0249c8a4cd4240a20717e7144852c861b8290e9e4c7',
      '16|02f8b5fc29575571508b6d0e503da0c4f298dc71098fb8d28c0f27fe82ae8e8a5a',
      '32|03f0aad58d35ce66a5079fe9d24ff8862a04d7ffdcd6683773e80a67f6f2e461e0',
      '32|0259f0b01c35e6331d95d25c0e45845fb03189964dc20a35bc6a90023a8c8aa71b',
    ];
    assert.deepEqual(channel.commitmentOutputs(50).map((o) => `${o.amount}|${o.B_}`), outputs);
    // The draft's message, spelled out, against the module (cashu-ts NUT-11 SIG_ALL).
    const message = funding.map((f) => f.secret + f.C).join('') + outputs.map((o) => o.replace('|', '')).join('');
    const expected = '92cc83021c6a89d461afce624895f38023f99dd82162c0e92acd28407175064d';
    assert.equal(bytesToHex(sha256(utf8ToBytes(message))), expected);
    assert.equal(channel.commitmentDigest(funding, 50), expected);
    // Both stage-1 keys sign it, and the receiver's check accepts Alice's signature only.
    const aliceSig = channel.signDigest(expected, channel.stage1SecretKey('sender', ALICE_SK));
    assert.ok(channel.verifySenderSignature(funding, 50, aliceSig));
    assert.ok(!channel.verifySenderSignature(funding, 49, aliceSig), 'not valid for another balance');
    const charlieSig = channel.signDigest(expected, channel.stage1SecretKey('receiver', CHARLIE_SK));
    assert.ok(!channel.verifySenderSignature(funding, 50, charlieSig));
  });

  describe('spilman-test-vector-rerandomized-keysetv2', () => {
    // The same inputs as spilman-test-vector-channel-id-keysetv2, with commitment_mode "rerandomized".
    const RR_ID = '4ac29fbee4af2638f606eb268ee68fcef5c012f23b85ce1d7bd0f0572cef4e55';
    const RR_PARAMS: ChannelParams = { ...PARAMS, commitment_mode: 'rerandomized' };
    const rr = new SpilmanChannel(RR_PARAMS, secretBytes, KEYSET);
    const R = '4242424242424242424242424242424242424242424242424242424242424242';

    it('channel_id: the ordinary TLV with record 26 (1a0101) appended', () => {
      const tag = sha256(utf8ToBytes('Cashu_Spilman_channel_id'));
      const tlv = concatBytes(encodeChannelParamsTlv(PARAMS, secretBytes), hexToBytes('1a0101'));
      assert.equal(bytesToHex(sha256(concatBytes(tag, tag, tlv))), RR_ID);
      // Our encoder and channel, directly and through the JSON parser.
      assert.equal(bytesToHex(encodeChannelParamsTlv(RR_PARAMS, secretBytes)), bytesToHex(tlv));
      assert.equal(rr.channelId, RR_ID);
      assert.ok(rr.rerandomized && !channel.rerandomized);
      const parsed = parseChannelParams(JSON.parse(JSON.stringify(RR_PARAMS)));
      assert.equal(parsed.commitment_mode, 'rerandomized');
      assert.equal(computeChannelId(parsed, secretBytes), RR_ID);
      assert.equal(SpilmanChannel.fromSecretKey(parsed, CHARLIE_SK, KEYSET, 'receiver').channelId, RR_ID);
      // Only the two spellings of the two modes are accepted.
      for (const bad of ['Rerandomized', 'rerandomised', '', null, 1, true, {}]) assert.throws(() => parseChannelParams({ ...PARAMS, commitment_mode: bad }), /commitment_mode/);
    });

    it('stage-1 tweaks, funding nonces/blindings/B, commitment original B, first receiver output', () => {
      const stage1 = {
        sender_stage1: ['fc64205dadd8ccc8b24551fe2a20b65b9186c22a06b5cbf5b2e7bc8e6b4f8f79', '02121baf8f199359d161388f5467632ddfcce3a4b3617aba0f6929c6f284a4c39d', ALICE_PK],
        receiver_stage1: ['49c7cf5c12f9be81cf2bd34ab4c61ff31e45857e2de79e5e75af4fe448127264', '03a9567bfea0e9a6087b858f7d8d68e12a14ee7908598760b4a3df18e03deadcb6', CHARLIE_PK],
        sender_stage1_refund: ['87f092d96075bca28091d7c84bb1b944e3ddd1fe832ffedee34087fb734582d0', '0284e9c49231d714feb9ce82cc49bcaf7b2f7328fe7bb4e8973264b7c7ca8b99d2', ALICE_PK],
      } as const;
      const keys: Record<string, string> = {};
      for (const [ctx, [scalar, blinded, pk]] of Object.entries(stage1)) {
        const s = stage1Scalar(secretBytes, RR_ID, ctx as keyof typeof stage1);
        assert.equal(s.toString(16).padStart(64, '0'), scalar, ctx);
        assert.equal(tweakPubkey(pk, s), blinded, ctx);
        keys[ctx] = blinded;
      }
      const funding = [
        [4, 'c4e320613b8eb478a057a1deb9b83722c08e308d3a5c5761f252ca9405294612', 'c05d9d6ee21fdb92ead9b20631622f39ea36713906e8e52d844afcbcc2111e19', '03db36aad87a3d63318d1bdffde5612f0977eb6e7b00a5da049496c29571fc3896'],
        [32, 'a20d5d81b36f9b67989ddfeae093c24021a89ae0f155a75fc35ba78947d4c02d', '29ef34cd9423e339d96debd8229c577fc91aafb8190476505ad1bfd43059be51', '035ce3de6a88792c1dbbf21638edf33632f21bb4ea408e30841d6a7a52c9e1dc2f'],
        [64, '71b2769aa9c87b5b17cb0a3049c8020183e403875a02b720bbb3c0eed827925b', 'e51ce23a76df1aea4a7a11d8d8fb2f49e033d544222f550fe0d2f9ac2d7fe739', '03da806f7ad57842db03508b2b4d4490ff4b77fa2fc854668f512e3d71a8e95b92'],
      ] as const;
      for (const [amount, nonce, r, B] of funding) {
        assert.equal(outputNonce(secretBytes, RR_ID, 'funding', amount, 0), nonce);
        const rr = outputBlindingFactor(secretBytes, RR_ID, 'funding', amount, 0);
        assert.equal(rr.toString(16).padStart(64, '0'), r);
        const secret = `["P2PK",{"data":"${keys.sender_stage1}","nonce":"${nonce}","tags":[["pubkeys","${keys.receiver_stage1}"],["locktime","1800000000"],["n_sigs","2"],["refund","${keys.sender_stage1_refund}"],["n_sigs_refund","1"],["sigflag","SIG_ALL"]]}]`;
        assert.equal(blindMessage(utf8ToBytes(secret), rr).B_.toHex(true), B, `funding B for ${amount}`);
      }
      const commitment = [
        ['receiver', 2, '034fc32375077464da875f4f3d2170c88524ea8a21c4a618788b60d15dc0fed350'],
        ['sender', 2, '032b2372376b633c6cbed38f92b1a58e794798ce5c424c2c2fc98fbb1f3524224e'],
        ['receiver', 16, '031280e44c1fa64affea6bfbfb91e91a3893cb95136ebc13ff2641291e23420a6f'],
        ['sender', 16, '022133466acdcd19f4bc3a16b898a5345d8a6b945ad98977815a5595a24690f729'],
        ['receiver', 32, '0253b8c12bfbb4338b19bb1dbd39bfeeb6e137fba0d71321c368cb09417d1e5fbe'],
        ['sender', 32, '02f2d58fbfc9c432cd25ac303d3fa8ec5231892c7e68db7517d6c5a99afb6a2f73'],
      ] as const;
      for (const [ctx, amount, B] of commitment) {
        const e = stage2Ephemeral(secretBytes, RR_ID, `${ctx}_stage2`, amount, 0);
        const { pubkey, E } = stage2Blind(ctx === 'receiver' ? CHARLIE_PK : ALICE_PK, e);
        const nonce = outputNonce(secretBytes, RR_ID, ctx, amount, 0);
        const secret = JSON.stringify(['P2PK', { data: pubkey, nonce, tags: [] }]);
        const r = outputBlindingFactor(secretBytes, RR_ID, ctx, amount, 0);
        assert.equal(blindMessage(utf8ToBytes(secret), r).B_.toHex(true), B, `original B for ${ctx}/${amount}`);
        if (ctx === 'receiver' && amount === 2) {
          assert.equal(secret, '["P2PK",{"data":"027c97f6c16fd40704f48bc8e367f2d6e97ea8c4d100efb5407d2d0b3b18397653","nonce":"41b6feffbd95b74d52a095f2a71b24718c17eaf9f72c9807de8584d2446583f4","tags":[]}]');
          assert.equal(E, '033a22797829425698ed72a87a7e064705d0dab5271465b2e9a18426a214d1ddc1');
          assert.equal(r.toString(16).padStart(64, '0'), 'f6235787d812fbd01f0fe000a9d3ef3eacb9c3fdb6f1c07065b3bb43f20f31d2');
        }
      }
    });

    it('t(R), authorization digest, signatures, issued points, effective blinding, DLEQ', () => {
      assert.equal(outputTweak(R).toString(16).padStart(64, '0'), 'ea8bfdd0711f5a0cdd1377930ed729ca779722a8a5f97156242fcef09965eeb5');

      // Ordinary funding for the rerandomized channel, in canonical order (C from the vector table).
      const fundingC: Record<number, string> = {
        4: '0328b7bc887cf2f2573ff3b0d494cec64f657b6f5fae6ba3a73033c74b01c546b1',
        32: '021bd8b6cffd743f4bfd7273bfbcec2a72508a9097ae965a50b186d5dcef45db0b',
        64: '0230bdb11b5cde516737a3a958f224bd0f5d50b220a0f99723544590a9ea45e2a3',
      };
      const funding = rr.fundingOutputs().map((o) => ({ secret: o.secret, C: fundingC[o.amount]! }));
      assert.deepEqual(rr.fundingOutputs().map((o) => o.amount), [4, 32, 64]);

      // Close balance 50: each party gets 2, 16, 32 (index 0), receiver before sender at equal amounts.
      const outs = rr.commitmentOutputs(50);
      assert.deepEqual(outs.map((o) => `${o.context}/${o.amount}/${o.index}`), ['receiver/2/0', 'sender/2/0', 'receiver/16/0', 'sender/16/0', 'receiver/32/0', 'sender/32/0']);

      // The authorization: the tagged NUT-03 #463 digest, not the ordinary SIG_ALL one.
      const DIGEST = '550e48d7ca225a71e32f840ded0d56cebb714614d794f45ecd9900851bc77fcf';
      assert.equal(rr.commitmentDigest(funding, 50), DIGEST);
      assert.notEqual(new SpilmanChannel({ ...RR_PARAMS, commitment_mode: undefined }, secretBytes, KEYSET).commitmentDigest(funding, 50), DIGEST);
      const zeroAux = new Uint8Array(32);
      const aliceStage1 = rr.stage1SecretKey('sender', ALICE_SK);
      const charlieStage1 = rr.stage1SecretKey('receiver', CHARLIE_SK);
      const ALICE_SIG = '3154dd8c95d31950c86cb268593898b4002e8787a833e03145780424853117a2d421a3c4c1de509d014fb1ba571a05ebf85f778ae3ad569a4926a889a6179431';
      const CHARLIE_SIG = 'bc54e6d7e6070bd54d4ce60eb19b3daf5749691ce120ed5d547486314e99b1b4e9a9c46a803be695835789573fcbadb7984ff20f643f09f4a3d4bfc50f6893eb';
      assert.equal(bytesToHex(schnorr.sign(hexToBytes(DIGEST), hexToBytes(aliceStage1), zeroAux)), ALICE_SIG);
      assert.equal(bytesToHex(schnorr.sign(hexToBytes(DIGEST), hexToBytes(charlieStage1), zeroAux)), CHARLIE_SIG);
      assert.ok(rr.verifySenderSignature(funding, 50, ALICE_SIG), 'Charlie accepts Alice’s rerandomized authorization');
      assert.ok(!rr.verifySenderSignature(funding, 49, ALICE_SIG));
      assert.ok(!rr.verifySenderSignature(funding, 50, CHARLIE_SIG));
      // An ordinary-mode signature on the same commitment does not authorize the rerandomized channel.
      const ordinaryDigest = SigAll.computeDigests(funding, outs.map((o) => rr.blindedMessage(o))).v0;
      assert.ok(!rr.verifySenderSignature(funding, 50, rr.signDigest(ordinaryDigest, aliceStage1)));

      // Issued (and NUT-09 query) points B + t(R)G.
      const issued: Record<string, [string, string]> = {
        'receiver/2': ['034fc32375077464da875f4f3d2170c88524ea8a21c4a618788b60d15dc0fed350', '02bceca6afa1aad6e4779428cfb77b41a1b21f2dd06e99ed34d02bed65e99d18a7'],
        'sender/2': ['032b2372376b633c6cbed38f92b1a58e794798ce5c424c2c2fc98fbb1f3524224e', '0345fb6df8631bd8c9d4a07e4af4190bb231a79be0793b7c7e22c4c054b3c6174e'],
        'receiver/16': ['031280e44c1fa64affea6bfbfb91e91a3893cb95136ebc13ff2641291e23420a6f', '0253bcc986ea2edfc0e471d602cfd66561262932efc864a82d113233aca2a66e3e'],
        'sender/16': ['022133466acdcd19f4bc3a16b898a5345d8a6b945ad98977815a5595a24690f729', '0332c7e42a11fbf425b3de0964112dd1758264ff1b0bba3e3b0a33687f4a79314f'],
        'receiver/32': ['0253b8c12bfbb4338b19bb1dbd39bfeeb6e137fba0d71321c368cb09417d1e5fbe', '032ddea275af1290f25e513a100869a0a5f25a44f8de57a9bd8c82c959110204eb'],
        'sender/32': ['02f2d58fbfc9c432cd25ac303d3fa8ec5231892c7e68db7517d6c5a99afb6a2f73', '02fa7b261f4c714e0403f04d5f0e38733fa1a1d0d3a519bb211d82d92120630044'],
      };
      for (const o of outs) {
        const [orig, iss] = issued[`${o.context}/${o.amount}`]!;
        assert.equal(o.B_, orig);
        assert.equal(rr.issuedPoint(o, R), iss);
        assert.equal(rr.issuedOutput(o, R).blindedMessage.B_, iss);
      }
      // Funding is issued by an ordinary swap in both modes.
      for (const o of rr.fundingOutputs()) assert.equal(rr.issuedPoint(o, R), o.B_);

      // The complete first receiver output (amount 2, index 0).
      const first = outs[0]!;
      assert.equal(first.p2pk_e, '033a22797829425698ed72a87a7e064705d0dab5271465b2e9a18426a214d1ddc1');
      const rEff = rr.issuedOutput(first, R).blindingFactor;
      assert.equal(rEff.toString(16).padStart(64, '0'), 'e0af5558493255dcfc235793b8ab190a69a209bfada2918aca112ba7bb3edf46');
      const sig = {
        id: KEYSET_ID,
        amount: 2,
        C_: '02bfc9bb27f79b56a73abadea90ec36a2603532d8118fafca41ecd47b3e1a75a65',
        dleq: { e: '26bb80907a6f099a36f330a836c2859b9909fa640dd8d79aab129da95bd4c1b6', s: '6f76ea6ea22f511175d3b3fe95483f783d169d6005b1ad0d9662137f5b747069' },
      };
      // The mint's DLEQ is on (B', C'), with the fixed test nonce 7: s·G − e·A = 7·G, s·B' − e·C' = 7·B'.
      const A = secp256k1.Point.fromHex(KEYS['2']!);
      const Bp = secp256k1.Point.fromHex(issued['receiver/2']![1]);
      const Cp = secp256k1.Point.fromHex(sig.C_);
      const e = BigInt('0x' + sig.dleq.e);
      const sS = BigInt('0x' + sig.dleq.s);
      const R1 = secp256k1.Point.BASE.multiply(sS).subtract(A.multiply(e));
      const R2 = Bp.multiply(sS).subtract(Cp.multiply(e));
      assert.ok(R1.equals(secp256k1.Point.BASE.multiply(7n)) && R2.equals(Bp.multiply(7n)), 'the DLEQ nonce is 7');
      assert.equal(bytesToHex(hash_e([R1, R2, A, Cp])), sig.dleq.e, 'NUT-12 challenge');
      const proof = rr.unblind(first, sig, KEYSET, R);
      assert.equal(proof.C, '02e9a1898dd5dc3d2ba36247f5388a0757ad4b82b59794a7e84a456ef8c70ddd67');
      assert.equal(proof.secret, first.secret);
      assert.equal(proof.dleq?.r, bytesToHex(numberToBytesBE(rEff, 32)), 'the proof DLEQ carries r + t');
      assert.ok(
        verifyDLEQProof_reblind(utf8ToBytes(first.secret), { e: hexToBytes(proof.dleq!.e), s: hexToBytes(proof.dleq!.s), r: rEff }, pointFromHex(proof.C), A),
        'the resulting proof DLEQ verifies',
      );
      // Missing or wrong R, or the unadjusted blinding, must fail.
      assert.throws(() => rr.unblind(first, sig, KEYSET), /rerandomization_r/);
      assert.throws(() => rr.unblind(first, sig, KEYSET, '43'.repeat(32)), /does not verify/);
      for (const bad of ['AB'.repeat(32), R.slice(2), R + '42']) assert.throws(() => rr.unblind(first, sig, KEYSET, bad), /64 lowercase hex/);
      assert.throws(() => channel.unblind(new SpilmanChannel(PARAMS, secretBytes, KEYSET).output('receiver', 2, 0), sig, KEYSET), /does not verify/);
      assert.throws(() => rr.outputData(first).toProof(sig as never, KEYSET as never), 'ordinary completion fails');
    });
  });

  describe('worked examples in the draft prose', () => {
    const tens: Record<string, string> = Object.fromEntries([1, 10, 100, 1000].map((a) => [String(a), ALICE_PK]));
    it('543 sats from powers of ten: 5x100, 4x10, 3x1 (12 outputs); with a 99 maximum, 54x10 and 3x1', () => {
      assert.deepEqual(new AmountRules(keysetAmounts(tens), 0, 0).select(543), [100, 100, 100, 100, 100, 10, 10, 10, 10, 1, 1, 1]);
      const capped = new AmountRules(keysetAmounts(tens), 99, 0).select(543);
      assert.equal(capped.filter((a) => a === 10).length, 54);
      assert.equal(capped.filter((a) => a === 1).length, 3);
      assert.equal(capped.length, 57);
    });
    it('input_fee_ppk 400: 7 is worth 5 after fees, so a 6-sat target needs 8 (worth 7)', () => {
      const r = new AmountRules(keysetAmounts(KEYS), 0, 400);
      assert.equal(r.valueAfterFees(7), 5);
      assert.equal(r.valueAfterFees(8), 7);
      assert.equal(r.inverseValue(6), 8);
    });
    it('the minimum funding amount satisfies capacity <= dvaf(dvaf(funding)) and nothing smaller does', () => {
      for (const fee of [0, 100, 400, 1000]) {
        for (const max of [0, 4, 64]) {
          const r = new AmountRules(keysetAmounts(KEYS), max, fee);
          for (const capacity of [1, 6, 50, 100, 1000]) {
            const f = r.minimumFundingAmount(capacity);
            assert.ok(r.fundingCovers(f, capacity), `fee ${fee} max ${max} cap ${capacity}`);
            for (let g = capacity; g < f; g++) assert.ok(!r.fundingCovers(g, capacity), `fee ${fee} max ${max} cap ${capacity}: ${g} also covers`);
          }
        }
      }
    });
  });
});
