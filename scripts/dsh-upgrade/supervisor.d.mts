import type { ChildProcess } from 'node:child_process'

export interface Deployment {
  checkout: string
  home?: string
}

interface ActiveDeployment extends Deployment {
  home: string
  fingerprint?: string
  developmentFingerprint?: string
  developmentSnapshot?: string
}

export interface Worker {
  child: ChildProcess
  closed: Promise<number>
  url: string
}

export interface StartMode {
  smoke?: boolean
  replacement?: boolean
  bundles?: readonly string[]
}

export function updateDirectory(source: string): string
export function loadDeployment(source: string, directory: string): Promise<ActiveDeployment>
export function supervise(options: {
  source: string
  directory: string
  deployment: ActiveDeployment
  initial: Worker
  start: (target: Deployment, mode: StartMode) => Promise<Worker>
  report: (message: string) => void
}): Promise<number>
