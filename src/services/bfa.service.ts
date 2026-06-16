// ─── RODAID · Servicio BFA · Blockchain Federal Argentina ─
import { ethers } from 'ethers'
import { env, isDev } from '../config/env'
import { logger } from '../middleware/logger'
import { BFAMintResult } from '../types'

// ABI mínimo del contrato RodaidCIT.sol (ERC-721)
const CIT_ABI = [
  'function mint(address to, string calldata hashCIT, string calldata numeroCIT) external returns (uint256 tokenId)',
  'function lockToken(uint256 tokenId, string calldata motivo) external',
  'function unlockToken(uint256 tokenId) external',
  'function transferToken(uint256 tokenId, address newOwner) external',
  'function tokenData(uint256 tokenId) external view returns (string hashCIT, string numeroCIT, bool locked)',
  'event CITMinted(uint256 indexed tokenId, address indexed owner, string hashCIT)',
  'event CITLocked(uint256 indexed tokenId, string motivo)',
]

// Stub para desarrollo local sin nodo BFA
class BFAServiceStub {
  async mint(_to: string, hashCIT: string, _numeroCIT: string): Promise<BFAMintResult> {
    logger.warn('⚠️  BFA STUB — acuñación simulada (configurar BFA_RPC_URL para producción)')
    await new Promise(r => setTimeout(r, 500))
    return {
      txHash:      '0x' + crypto.randomUUID().replace(/-/g, '') + '0000',
      tokenId:     Math.floor(Math.random() * 9000) + 1000,
      blockNumber: 1_000_000,
      gasUsed:     '85000',
    }
  }

  async lockToken(_tokenId: number, _motivo: string): Promise<string> {
    return '0x' + crypto.randomUUID().replace(/-/g, '')
  }

  async unlockToken(_tokenId: number): Promise<string> {
    logger.warn('⚠️  BFA STUB — unlock simulado')
    return '0x' + crypto.randomUUID().replace(/-/g, '')
  }

  async getTokenData(_tokenId: number) {
    return { hashCIT: '0x0', numeroCIT: 'RCIT-STUB', locked: false }
  }
}

class BFAServiceReal {
  private provider: ethers.JsonRpcProvider
  private wallet: ethers.Wallet
  private contract: ethers.Contract

  constructor() {
    this.provider = new ethers.JsonRpcProvider(env.BFA_RPC_URL)
    this.wallet   = new ethers.Wallet(env.BFA_WALLET_PRIVATE_KEY!, this.provider)
    this.contract = new ethers.Contract(env.BFA_CONTRACT_ADDRESS!, CIT_ABI, this.wallet)
  }

  async mint(to: string, hashCIT: string, numeroCIT: string): Promise<BFAMintResult> {
    logger.info({ to, hashCIT, numeroCIT }, 'BFA: iniciando acuñación CIT')
    const tx      = await this.contract.mint(to, hashCIT, numeroCIT)
    const receipt = await tx.wait()
    const event   = receipt.logs
      .map((log: ethers.Log) => {
        try { return this.contract.interface.parseLog(log) } catch { return null }
      })
      .find((e: ethers.LogDescription | null) => e?.name === 'CITMinted')

    const tokenId = event ? Number(event.args.tokenId) : 0
    logger.info({ txHash: receipt.hash, tokenId, blockNumber: receipt.blockNumber }, 'BFA: CIT acuñado')

    return {
      txHash:      receipt.hash,
      tokenId,
      blockNumber: receipt.blockNumber,
      gasUsed:     receipt.gasUsed.toString(),
    }
  }

  async lockToken(tokenId: number, motivo: string): Promise<string> {
    const tx      = await this.contract.lockToken(tokenId, motivo)
    const receipt = await tx.wait()
    return receipt.hash
  }

  async unlockToken(tokenId: number): Promise<string> {
    const tx      = await this.contract.unlockToken(tokenId)
    const receipt = await tx.wait()
    return receipt.hash
  }

  async getTokenData(tokenId: number) {
    return this.contract.tokenData(tokenId)
  }
}

// Exporta la implementación adecuada según el entorno
const hasRealConfig = env.BFA_RPC_URL && env.BFA_WALLET_PRIVATE_KEY && env.BFA_CONTRACT_ADDRESS
export const bfaService: BFAServiceReal | BFAServiceStub =
  hasRealConfig ? new BFAServiceReal() : new BFAServiceStub()
