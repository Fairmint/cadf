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


exports.CadfDeclaration_ChangeObservers = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({newObservers: damlTypes.List(damlTypes.Party).decoder, }); }),
  encode: function (__typed__) {
  return {
    newObservers: damlTypes.List(damlTypes.Party).encode(__typed__.newObservers),
  };
}
,
};



exports.CadfDeclaration_Extend = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({next: exports.CadfDeclaration.decoder, }); }),
  encode: function (__typed__) {
  return {
    next: exports.CadfDeclaration.encode(__typed__.next),
  };
}
,
};



exports.CadfDeclaration_Advance = {
  decoder: damlTypes.lazyMemo(function () { return jtv.object({next: exports.CadfDeclaration.decoder, }); }),
  encode: function (__typed__) {
  return {
    next: exports.CadfDeclaration.encode(__typed__.next),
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
  templateIdWithPackageId: '2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090:Cadf.Declaration:CadfDeclaration',
  keyDecoder: damlTypes.lazyMemo(function () { return jtv.constant(undefined); }),
  keyEncode: function () { throw 'EncodeError'; },
  decoder: damlTypes.lazyMemo(function () { return jtv.object({publisher: damlTypes.Party.decoder, observers: damlTypes.List(damlTypes.Party).decoder, feedId: damlTypes.Text.decoder, asOf: damlTypes.Time.decoder, specVersion: damlTypes.Text.decoder, profiles: damlTypes.List(damlTypes.Text).decoder, methodologyHash: damlTypes.Text.decoder, mode: exports.Mode.decoder, merkleRoot: damlTypes.Text.decoder, items: damlTypes.List(damlTypes.Text).decoder, signingKeyId: damlTypes.Text.decoder, supersedes: jtv.Decoder.withDefault(null, damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).decoder), history: jtv.Decoder.withDefault(null, damlTypes.Optional(exports.History).decoder), }); }),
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
    supersedes: damlTypes.Optional(damlTypes.ContractId(exports.CadfDeclaration)).encode(__typed__.supersedes),
    history: damlTypes.Optional(exports.History).encode(__typed__.history),
  };
}
,
  CadfDeclaration_Extend: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_Extend',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_Extend.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_Extend.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.ContractId(exports.CadfDeclaration).decoder; }),
    resultEncode: function (__typed__) { return damlTypes.ContractId(exports.CadfDeclaration).encode(__typed__); },
  },
  CadfDeclaration_Advance: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_Advance',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_Advance.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_Advance.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.ContractId(exports.CadfDeclaration).decoder; }),
    resultEncode: function (__typed__) { return damlTypes.ContractId(exports.CadfDeclaration).encode(__typed__); },
  },
  CadfDeclaration_Check: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_Check',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_Check.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_Check.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration.decoder; }),
    resultEncode: function (__typed__) { return exports.CadfDeclaration.encode(__typed__); },
  },
  Archive: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'Archive',
    argumentDecoder: damlTypes.lazyMemo(function () { return pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive.decoder; }),
    argumentEncode: function (__typed__) { return pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.Unit.decoder; }),
    resultEncode: function (__typed__) { return damlTypes.Unit.encode(__typed__); },
  },
  CadfDeclaration_ChangeObservers: {
    template: function () { return exports.CadfDeclaration; },
    choiceName: 'CadfDeclaration_ChangeObservers',
    argumentDecoder: damlTypes.lazyMemo(function () { return exports.CadfDeclaration_ChangeObservers.decoder; }),
    argumentEncode: function (__typed__) { return exports.CadfDeclaration_ChangeObservers.encode(__typed__); },
    resultDecoder: damlTypes.lazyMemo(function () { return damlTypes.ContractId(exports.CadfDeclaration).decoder; }),
    resultEncode: function (__typed__) { return damlTypes.ContractId(exports.CadfDeclaration).encode(__typed__); },
  },
}

);


damlTypes.registerTemplate(exports.CadfDeclaration, ['2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090', '16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d', 'f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85', '61d7b2fca74e28cdd2c59f4c6c241cd97600e1070d5368d44a279506a991a4b7', 'b35b75fbbb6c24ca9ba3cf04d38ec24e81ef480ea1683165521f1565a75aa32a', '#cadf-declaration']);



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

