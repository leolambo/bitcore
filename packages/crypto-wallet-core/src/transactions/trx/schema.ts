/*
 * TRON protobuf field numbers used by the TransferContract codec. Checked against java-tron
 * GreatVoyage-v4.8.1 protocol/src/main/protos/core/Tron.proto (Transaction, Transaction.raw,
 * Transaction.Contract) and core/contract/balance_contract.proto (TransferContract), and against
 * the code tronweb 6.5.2 generates from the same files.
 */
export const TRANSFER_CONTRACT = 1;
export const TRANSFER_CONTRACT_TYPE_URL = 'type.googleapis.com/protocol.TransferContract';

export const TX_RAW_DATA = 1;
export const TX_SIGNATURE = 2;
export const RAW_REF_BLOCK_BYTES = 1;
export const RAW_REF_BLOCK_HASH = 4;
export const RAW_EXPIRATION = 8;
export const RAW_CONTRACT = 11;
export const RAW_TIMESTAMP = 14;
export const CONTRACT_TYPE = 1;
export const CONTRACT_PARAMETER = 2;
export const ANY_TYPE_URL = 1;
export const ANY_VALUE = 2;
export const TRANSFER_OWNER = 1;
export const TRANSFER_TO = 2;
export const TRANSFER_AMOUNT = 3;

/*
 * TRC-20 transfers: Transaction.Contract.ContractType.TriggerSmartContract and smart_contract.proto's
 * TriggerSmartContract, plus Transaction.raw.fee_limit. Checked against tronweb 6.5.2's generated
 * Tron_pb.cjs and smart_contract_pb.cjs.
 */
export const TRIGGER_SMART_CONTRACT = 31;
export const TRIGGER_SMART_CONTRACT_TYPE_URL = 'type.googleapis.com/protocol.TriggerSmartContract';
export const RAW_FEE_LIMIT = 18;
export const TRIGGER_OWNER = 1;
export const TRIGGER_CONTRACT = 2;
export const TRIGGER_DATA = 4;
