"use strict";
/* eslint-disable-next-line no-unused-vars */
function __export(m) {
/* eslint-disable-next-line no-prototype-builtins */
    for (var p in m) if (!exports.hasOwnProperty(p)) exports[p] = m[p];
}
Object.defineProperty(exports, "__esModule", { value: true });
/* eslint-disable-next-line no-unused-vars */
var jtv = require('@mojotech/json-type-validation');
/* eslint-disable-next-line no-unused-vars */
var damlTypes = require('@daml/types');

var pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69 = require('../../deps/ghc-stdlib-DA-Internal-Template-1.0.0');


exports.CadfDeclaration_RemoveObservers = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({removed: damlTypes.List(damlTypes.Party).decoder, }); }),
  encode: function (__typed__) {
  return {
    removed: damlTypes.List(damlTypes.Party).encode(__typed__.removed),
  };
}
,
};



exports.CadfDeclaration_AddObservers = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({added: damlTypes.List(damlTypes.Party).decoder, }); }),
  encode: function (__typed__) {
  return {
    added: damlTypes.List(damlTypes.Party).encode(__typed__.added),
  };
}
,
};



exports.CadfDeclaration_Advance = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({snapshot: exports.Snapshot.decoder, }); }),
  encode: function (__typed__) {
  return {
    snapshot: exports.Snapshot.encode(__typed__.snapshot),
  };
}
,
};



exports.CadfDeclaration_Check = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({checker: damlTypes.Party.decoder, }); }),
  encode: function (__typed__) {
  return {
    checker: damlTypes.Party.encode(__typed__.checker),
  };
}
,
};



exports.CadfDeclaration = damlTypes.assembleTemplate(
{
  templateId: '#cadf-declaration:Cadf.Declaration:CadfDeclaration',
  templateIdWithPackageId: 'b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f:Cadf.Declaration:CadfDeclaration',
  keyDecoder: damlTypes.lazyMemo(function () { return jtv.constant(undefined); }),
  keyEncode: function () { throw 'EncodeError'; },
  decoder: damlTypes.lazyMemo(function () { return jtv.object({publisher: damlTypes.Party.decoder, observers: damlTypes.List(damlTypes.Party).decoder, feedId: damlTypes.Text.decoder, asOf: damlTypes.Time.decoder, specVersion: damlTypes.Text.decoder, profiles: damlTypes.List(damlTypes.Text).decoder, methodologyHash: damlTypes.Text.decoder, mode: exports.Mode.decoder, merkleRoot: damlTypes.Text.decoder, items: damlTypes.List(damlTypes.Text).decoder, signingKeyId: damlTypes.Text.decoder, revision: damlTypes.Int.decoder, supersedes: jtv.Decoder.withDefault(null, damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).decoder), history: exports.History.decoder, }); }),
  encode: function (__typed__) {
  return {
    publisher: damlTypes.Party.encode(__typed__.publisher),
    observers: damlTypes.List(damlTypes.Party).encode(__typed__.observers),
    feedId: damlTypes.Text.encode(__typed__.feedId),
    asOf: damlTypes.Time.encode(__typed__.asOf),
    specVersion: damlTypes.Text.encode(__typed__.specVersion),
    profiles: damlTypes.List(damlTypes.Text).encode(__typed__.profiles),
    methodologyHash: damlTypes.Text.encode(__typed__.methodologyHash),
    mode: exports.Mode.encode(__typed__.mode),
    merkleRoot: damlTypes.Text.encode(__typed__.merkleRoot),
    items: damlTypes.List(damlTypes.Text).encode(__typed__.items),
    signingKeyId: damlTypes.Text.encode(__typed__.signingKeyId),
    revision: damlTypes.Int.encode(__typed__.revision),
    supersedes: damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).encode(__typed__.supersedes),
    history: exports.History.encode(__typed__.history),
  };
}
,
  CadfDeclaration_Check: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_Check',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_Check.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_Check.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration.decoder; }),
    resultEncode: function (__typed__) { return exports.CadfDeclaration.encode(__typed__); },
  },
  CadfDeclaration_Advance: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_Advance',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_Advance.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_Advance.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.ContractId(exports.CadfDeclaration).decoder; }),
    resultEncode: function (__typed__) { return damlTypes.ContractId(exports.CadfDeclaration).encode(__typed__); },
  },
  CadfDeclaration_AddObservers: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_AddObservers',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_AddObservers.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_AddObservers.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.ContractId(exports.CadfDeclaration).decoder; }),
    resultEncode: function (__typed__) { return damlTypes.ContractId(exports.CadfDeclaration).encode(__typed__); },
  },
  Archive: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'Archive',
    argumentDecoder: damlTypes.lazyMemo(function () { return pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive.decoder; }),
    argumentEncode: function (__typed__) { return pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.Unit.decoder; }),
    resultEncode: function (__typed__) { return damlTypes.Unit.encode(__typed__); },
  },
  CadfDeclaration_RemoveObservers: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_RemoveObservers',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_RemoveObservers.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_RemoveObservers.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.ContractId(exports.CadfDeclaration).decoder; }),
    resultEncode: function (__typed__) { return damlTypes.ContractId(exports.CadfDeclaration).encode(__typed__); },
  },
}

);


damlTypes.registerTemplate(exports.CadfDeclaration, ['b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f', '#cadf-declaration']);



exports.Snapshot = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({asOf: damlTypes.Time.decoder, specVersion: damlTypes.Text.decoder, profiles: damlTypes.List(damlTypes.Text).decoder, methodologyHash: damlTypes.Text.decoder, mode: exports.Mode.decoder, merkleRoot: damlTypes.Text.decoder, items: damlTypes.List(damlTypes.Text).decoder, signingKeyId: damlTypes.Text.decoder, revision: damlTypes.Int.decoder, supersedes: jtv.Decoder.withDefault(null, damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).decoder), logRoot: damlTypes.Text.decoder, }); }),
  encode: function (__typed__) {
  return {
    asOf: damlTypes.Time.encode(__typed__.asOf),
    specVersion: damlTypes.Text.encode(__typed__.specVersion),
    profiles: damlTypes.List(damlTypes.Text).encode(__typed__.profiles),
    methodologyHash: damlTypes.Text.encode(__typed__.methodologyHash),
    mode: exports.Mode.encode(__typed__.mode),
    merkleRoot: damlTypes.Text.encode(__typed__.merkleRoot),
    items: damlTypes.List(damlTypes.Text).encode(__typed__.items),
    signingKeyId: damlTypes.Text.encode(__typed__.signingKeyId),
    revision: damlTypes.Int.encode(__typed__.revision),
    supersedes: damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).encode(__typed__.supersedes),
    logRoot: damlTypes.Text.encode(__typed__.logRoot),
  };
}
,
};



exports.History = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({size: damlTypes.Int.decoder, root: damlTypes.Text.decoder, previous: jtv.Decoder.withDefault(null, damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).decoder), }); }),
  encode: function (__typed__) {
  return {
    size: damlTypes.Int.encode(__typed__.size),
    root: damlTypes.Text.encode(__typed__.root),
    previous: damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).encode(__typed__.previous),
  };
}
,
};



exports.Mode = {
  Root: 'Root',
  Full: 'Full',
  keys: ['Root','Full',],
  decoder: damlTypes.lazyMemo(function () { return jtv.oneOf(jtv.constant(exports.Mode.Root), jtv.constant(exports.Mode.Full)); }),
  encode: function (__typed__) { return __typed__; },
};

