// Generated from Cadf/Declaration.daml
/* eslint-disable @typescript-eslint/camelcase */
/* eslint-disable @typescript-eslint/no-namespace */
/* eslint-disable @typescript-eslint/no-use-before-define */
import * as jtv from '@mojotech/json-type-validation';
import * as damlTypes from '@daml/types';

import * as pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69 from '../../deps/ghc-stdlib-DA-Internal-Template-1.0.0';

export declare type CadfDeclaration_RemoveObservers = {
  removed: damlTypes.Party[];
};

export declare const CadfDeclaration_RemoveObservers:
  damlTypes.Serializable<CadfDeclaration_RemoveObservers> & {
  }
;


export declare type CadfDeclaration_AddObservers = {
  added: damlTypes.Party[];
};

export declare const CadfDeclaration_AddObservers:
  damlTypes.Serializable<CadfDeclaration_AddObservers> & {
  }
;


export declare type CadfDeclaration_Advance = {
  snapshot: Snapshot;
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
  revision: damlTypes.Int;
  supersedes: damlTypes.Optional<damlTypes.ContractId<CadfDeclaration>>;
  history: History;
};

export declare interface CadfDeclarationInterface {
  CadfDeclaration_Check: damlTypes.Choice<CadfDeclaration, CadfDeclaration_Check, CadfDeclaration, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  CadfDeclaration_Advance: damlTypes.Choice<CadfDeclaration, CadfDeclaration_Advance, damlTypes.ContractId<CadfDeclaration>, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  CadfDeclaration_AddObservers: damlTypes.Choice<CadfDeclaration, CadfDeclaration_AddObservers, damlTypes.ContractId<CadfDeclaration>, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  Archive: damlTypes.Choice<CadfDeclaration, pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive, {}, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
  CadfDeclaration_RemoveObservers: damlTypes.Choice<CadfDeclaration, CadfDeclaration_RemoveObservers, damlTypes.ContractId<CadfDeclaration>, undefined> & damlTypes.ChoiceFrom<damlTypes.Template<CadfDeclaration, undefined>>;
}
export declare const CadfDeclaration:
  damlTypes.Template<CadfDeclaration, undefined, '#cadf-declaration:Cadf.Declaration:CadfDeclaration'> &
  damlTypes.ToInterface<CadfDeclaration, never> &
  CadfDeclarationInterface;

export declare namespace CadfDeclaration {
}



export declare type Snapshot = {
  asOf: damlTypes.Time;
  specVersion: string;
  profiles: string[];
  methodologyHash: string;
  mode: Mode;
  merkleRoot: string;
  items: string[];
  signingKeyId: string;
  revision: damlTypes.Int;
  supersedes: damlTypes.Optional<damlTypes.ContractId<CadfDeclaration>>;
  logRoot: string;
};

export declare const Snapshot:
  damlTypes.Serializable<Snapshot> & {
  }
;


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

