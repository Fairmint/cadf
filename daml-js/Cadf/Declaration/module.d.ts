// Generated from Cadf/Declaration.daml
/* eslint-disable @typescript-eslint/camelcase */
/* eslint-disable @typescript-eslint/no-namespace */
/* eslint-disable @typescript-eslint/no-use-before-define */
import * as jtv from '@mojotech/json-type-validation';
import * as damlTypes from '@daml/types';

import * as pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69 from '../../deps/ghc-stdlib-DA-Internal-Template-1.0.0';

export declare type CadfDeclaration_ChangeObservers = {
  newObservers: damlTypes.Party[];
};

export declare const CadfDeclaration_ChangeObservers:
  damlTypes.Serializable<CadfDeclaration_ChangeObservers> & {
  }
;


export declare type CadfDeclaration_Extend = {
  next: CadfDeclaration;
};

export declare const CadfDeclaration_Extend:
  damlTypes.Serializable<CadfDeclaration_Extend> & {
  }
;


export declare type CadfDeclaration_Advance = {
  next: CadfDeclaration;
};

export declare const CadfDeclaration_Advance:
  damlTypes.Serializable<CadfDeclaration_Advance> & {
  }
;


export declare type CadfDeclaration_Check = {
  checker: damlTypes.Party;
};

export declare const CadfDeclaration_Check:
  damlTypes.Serializable<CadfDeclaration_Check> & {
  }
;


export declare type CadfDeclaration = {
  publisher: damlTypes.Party;
  observers: damlTypes.Party[];
  feedId: string;
  asOf: damlTypes.Time;
  specVersion: string;
  profiles: string[];
  methodologyHash: string;
  mode: Mode;
  merkleRoot: string;
  items: string[];
  signingKeyId: string;
  supersedes: damlTypes.Optional<damlTypes.ContractId<CadfDeclaration>>;
  history: damlTypes.Optional<History>;
};

export declare interface CadfDeclarationInterface {
  CadfDeclaration_Extend: damlTypes.Choice<CadfDeclaration, CadfDeclaration_Extend, damlTypes.ContractId<CadfDeclaration>, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  CadfDeclaration_Advance: damlTypes.Choice<CadfDeclaration, CadfDeclaration_Advance, damlTypes.ContractId<CadfDeclaration>, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  CadfDeclaration_Check: damlTypes.Choice<CadfDeclaration, CadfDeclaration_Check, CadfDeclaration, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  Archive: damlTypes.Choice<CadfDeclaration, pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive, {}, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  CadfDeclaration_ChangeObservers: damlTypes.Choice<CadfDeclaration, CadfDeclaration_ChangeObservers, damlTypes.ContractId<CadfDeclaration>, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
}
export declare const CadfDeclaration:
  damlTypes.Template<CadfDeclaration, undefined, '#cadf-declaration:Cadf.Declaration:CadfDeclaration'> &
  damlTypes.ToInterface<CadfDeclaration, never> &
  CadfDeclarationInterface;

export declare namespace CadfDeclaration {
}



export declare type History = {
  size: damlTypes.Int;
  root: string;
  previous: damlTypes.Optional<damlTypes.ContractId<CadfDeclaration>>;
};

export declare const History:
  damlTypes.Serializable<History> & {
  }
;


export declare type Mode =
  | 'Root'
  | 'Full'
;

export declare const Mode:
  damlTypes.Serializable<Mode> & {
  }
& { readonly keys: Mode[] } & { readonly [e in Mode]: e }
;

