/*
 * Copyright 2025-2026 Basislager Services
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <http://www.gnu.org/licenses/>.
 */

import { retryFetch, sleep, Logging } from './utils.js'

/** Get the URL for the live ticker hub. */
function hubUrl(path) {
  path = path.startsWith('/') ? path : `/${path}`
  return new URL('https://live.derstandard.at/jetzt/signalr/hub' + path)
}

/** Get the URL for the regular ticker API. */
function apiUrl(path) {
  path = path.startsWith('/') ? path : `/${path}`
  return new URL('https://www.derstandard.at/jetzt/api' + path)
}

/** Connect to a ticker and monitor it. */
export class Ticker extends Logging {
  static #CONNECTION_TIMEOUT = 600 * 1000
  static #RECONNECT_JITTER = 0.5
  static #CONNECTION_POLL_INTERVAL = 30 * 1000
  static #INIT_POSTINGS_DELAY = 1000
  static #RECONNECT_DELAY = 1000

  constructor(tickerId, { initPostings = 100, initThreads = 10, corsProxy = '', sessionId = null } = {}) {
    super()
    this.tickerId = tickerId
    this.abortController = null
    this.initPostings = initPostings
    this.initThreads = initThreads
    this.corsProxy = corsProxy && !corsProxy.endsWith('/') ? `${corsProxy}/` : corsProxy
    this.lastActivity = Date.now()
    this.intervalId = null
    this.fetchConfig = { scale: 5000, fetchArgs: { headers: { 'Session-ID': sessionId } } }
  }

  /** Event handler for received postings. */
  onposting = null

  /** Event handler for vote updates. */
  onvoteupdate = null

  /**
   * Establish a connection to the ticker and start monitoring it.
   * This function also runs static initialization from existing postings.
   *
   * It should be safe to call this multiple times, in which case any existing
   * connection is closed.
   */
  async connect() {
    this.#closeConnection()
    await this.#connectLongPolling()
    await this.#initializePostings()

    if (this.intervalId === null)
      this.intervalId = setInterval(async () => this.#checkTimeout(), Ticker.#CONNECTION_POLL_INTERVAL)
  }

  async #checkTimeout() {
    const timeout = Ticker.#CONNECTION_TIMEOUT * (1 + Ticker.#RECONNECT_JITTER * Math.random())
    if (this.abortController === null) {
      this.warn('Not connected. Connecting now...')
      await this.connect()
    } else if (Date.now() > this.lastActivity + timeout) {
      this.warn('Connection timed out. Reconnecting...')
      this.#closeConnection()
      await this.#connectLongPolling()
    }
  }

  /** Establish a connection to the ticker via SignalR long polling. */
  async #connectLongPolling() {
    const controller = new AbortController()
    this.abortController = controller
    const connection = await this.#startConnection()
    if (controller.signal.aborted) return
    this.#pollLoop(controller, connection).catch((err) => {
      if (!controller.signal.aborted) this.error('Long polling failed:', err)
    })
  }

  /** Run the SignalR negotiate/connect/start handshake. */
  async #startConnection() {
    const common = {
      clientProtocol: '1.5',
      connectionData: '[{"name": "reporthub"}]',
      lbid: this.tickerId,
    }

    const negUrl = this.corsProxy + hubUrl('/negotiate') + '?' + new URLSearchParams(common)
    const connData = await (await retryFetch(negUrl, this.fetchConfig)).json()

    const payload = {
      ...common,
      transport: 'longPolling',
      connectionToken: connData.ConnectionToken,
    }
    const query = '?' + new URLSearchParams(payload)

    const connectUrl = this.corsProxy + hubUrl('/connect') + query
    const connectData = await (await retryFetch(connectUrl, this.fetchConfig)).json()
    this.#handleLiveMessage(connectData)

    const startUrl = this.corsProxy + hubUrl('/start') + query
    await retryFetch(startUrl, this.fetchConfig)

    return {
      payload,
      messageId: connectData.C,
      groupsToken: connectData.G,
    }
  }

  /** Continuously poll the SignalR hub for new messages. */
  async #pollLoop(controller, { payload, messageId, groupsToken }) {
    while (!controller.signal.aborted) {
      const pollParams = { ...payload }
      if (messageId) pollParams.messageId = messageId
      if (groupsToken) pollParams.groupsToken = groupsToken

      const pollUrl = this.corsProxy + hubUrl('/poll') + '?' + new URLSearchParams(pollParams)
      let reconnect = true
      try {
        const resp = await fetch(pollUrl, { ...this.fetchConfig.fetchArgs, signal: controller.signal })
        if (!resp.ok) {
          this.warn(`Poll request failed with status ${resp.status}. Reconnecting...`)
        } else {
          const msg = await resp.json()
          if (msg.C !== undefined) messageId = msg.C
          if (msg.G !== undefined) groupsToken = msg.G
          this.#handleLiveMessage(msg)
          reconnect = Boolean(msg.D)
        }
      } catch (err) {
        if (!controller.signal.aborted) this.warn('Poll request failed. Reconnecting...', err)
      }

      if (controller.signal.aborted) break
      if (reconnect) {
        await sleep(Ticker.#RECONNECT_DELAY)
        if (controller.signal.aborted) break
        const connection = await this.#startConnection()
        payload = connection.payload
        messageId = connection.messageId
        groupsToken = connection.groupsToken
      }
    }
  }

  #closeConnection() {
    if (this.abortController === null) return
    this.abortController.abort()
    this.abortController = null
  }

  /** Parse message and call appropriate handlers with sanitized messages. */
  #handleLiveMessage(data) {
    for (const ea of data.M || []) {
      if (ea.M === 'addPostings' || ea.M === 'updateVotes') {
        this.lastActivity = Date.now()
      }
      if (ea.M === 'addPostings' && this.onposting !== null) {
        for (const eb of ea.A || []) {
          for (const ec of eb) {
            this.#handlePosting(ec, 'live')
          }
        }
      } else if (ea.M === 'updateVotes' && this.onvoteupdate !== null) {
        for (const eb of ea.A || []) {
          for (const ec of eb) {
            this.#handleVoteUpdate(ec, 'live')
          }
        }
      }
    }
  }

  /** Get at most `initPostings` from the last `initThreads` threads. */
  async #initializePostings() {
    if (this.onposting === null || this.initPostings === 0 || this.initThreads === 0) {
      return
    }

    const threadUrl = this.corsProxy + apiUrl(`/redcontent?id=${this.tickerId}&ps=${this.initThreads}`)
    const threadResp = await retryFetch(threadUrl, this.fetchConfig)
    const threadData = await threadResp.json()

    let postingCount = 0
    for (const thread of threadData.rcs.slice(0, this.initThreads)) {
      const threadId = thread.id
      let postUrl = this.corsProxy + apiUrl(`/postings?objectId=${this.tickerId}&redContentId=${threadId}`)
      while (true) {
        const postResp = await retryFetch(postUrl, this.fetchConfig)
        const postings = (await postResp.json()).p
        postingCount += postings.length

        for (const p of postings) {
          this.#handlePosting(p, 'history')
          this.#handleVoteUpdate(p, 'history')
        }

        if (postings.length === 0 || postingCount > this.initPostings) break

        const lastId = postings[postings.length - 1].pid
        postUrl =
          this.corsProxy +
          apiUrl(`/postings?objectId=${this.tickerId}&redContentId=${threadId}&skipToPostingId=${lastId}`)
        await sleep(Ticker.#INIT_POSTINGS_DELAY)
      }
      if (postingCount > this.initPostings) break
    }
  }

  #handlePosting(e, source) {
    const posting = {
      user_id: e.cid,
      user: e.cn,
      title: e.hl,
      message: e.tx,
      ticker_id: e.oid,
      thread_id: e.rid,
      posting_id: e.pid,
      parent_id: e.ppid,
      published: new Date(e.cd),
      source: source,
    }
    this.debug(posting)
    this.onposting(posting)
  }

  #handleVoteUpdate(e, source) {
    const update = {
      ticker_id: e.oid,
      thread_id: e.rid,
      posting_id: e.pid === undefined ? null : e.pid,
      positive: e.pvc || e.vp,
      negative: e.nvc || e.vn,
      source: source,
    }
    this.onvoteupdate(update)
  }
}
