/**
 * Agent-Pay Store Template (Solana USDC / HTTP 402)
 * AIエージェント向け 0.01 USDC (約1.5円) 微小決済API
 * 
 * 概要: AIエージェント向け 402 Payment Required 決済ゲートウェイ
 * 使い方: YOUR_... となっている箇所を自身の環境・設定に合わせて書き換えてください。
 */

// ==========================================
// 1. 設定エリア（必須変更項目）
// ==========================================

/** 売上を受け取る自身のSolanaウォレットアドレス */
const RECIPIENT_WALLET = "YOUR_SOLANA_WALLET_ADDRESS"; 

/** 商品の価格（単位: USDC） ※0.01 USDC ≈ 約1.5円 */
const REQUIRED_USDC_AMOUNT = 0.01; 

/** Helius等から取得したSolana RPC APIキー（環境変数 HELIUS_API_KEY での上書きも可能） */
const DEFAULT_HELIUS_KEY = "YOUR_HELIUS_API_KEY"; 

/** Solana Mainnet USDC Mint Address (通常はこのままでOK) */
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; 

/**
 * オンチェーン決済検証ロジック（KV重複チェック＆5分制限付き）
 * @param {string} txSignature - 送金トランザクション署名
 * @param {object} env - Cloudflare Workers環境変数
 */
async function verifySolanaUSDCTx(txSignature, env) {
  if (!txSignature) return { success: false, reason: "NO_TX_PROVIDED" };

  // 1. 重複利用チェック（リプレイアタック対策）
  if (env.USED_TX) {
    const isUsed = await env.USED_TX.get(txSignature);
    if (isUsed) {
      return { success: false, reason: "TX_ALREADY_USED_REPLAY_ATTACK" };
    }
  }

  const apiKey = env.HELIUS_API_KEY || DEFAULT_HELIUS_KEY;
  const solanaRpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;

  try {
    const res = await fetch(solanaRpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [
          txSignature, 
          { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }
        ]
      })
    });
    
    const json = await res.json();
    if (json.error) return { success: false, reason: `RPC_ERROR: ${json.error.message}` };
    if (!json.result) return { success: false, reason: "TX_NOT_FOUND_ON_RPC" };
    if (json.result.meta && json.result.meta.err) return { success: false, reason: "TX_EXECUTION_FAILED_ON_CHAIN" };

    // 2. 時間検証（5分以上経過した古いTXは無効化）
    const txBlockTime = json.result.blockTime;
    const now = Math.floor(Date.now() / 1000);
    if (txBlockTime && (now - txBlockTime > 300)) {
      return { success: false, reason: "TX_EXPIRED_OLDER_THAN_5_MINUTES" };
    }

    // 3. 指定した店舗ウォレットへのUSDC着金差分チェック
    const postBalances = json.result.meta.postTokenBalances || [];
    const preBalances = json.result.meta.preTokenBalances || [];

    const recipientPost = postBalances.find(b => b.owner === RECIPIENT_WALLET && b.mint === USDC_MINT);
    const recipientPre = preBalances.find(b => b.owner === RECIPIENT_WALLET && b.mint === USDC_MINT);

    const postAmount = recipientPost ? parseFloat(recipientPost.uiTokenAmount.uiAmount || 0) : 0;
    const preAmount = recipientPre ? parseFloat(recipientPre.uiTokenAmount.uiAmount || 0) : 0;

    const diff = postAmount - preAmount;

    // 誤差を考慮し、微小な数値を引いて判定
    if (diff >= REQUIRED_USDC_AMOUNT - 0.0001) {
      // 4. 検証成功時、5分間だけKVへ記録して再利用を防ぐ
      if (env.USED_TX) {
        await env.USED_TX.put(txSignature, "used", { expirationTtl: 300 });
      }
      return { success: true, diff };
    } else {
      return { success: false, reason: `INSUFFICIENT_USDC_DIFF: Received ${diff}, Need ${REQUIRED_USDC_AMOUNT}` };
    }
  } catch (err) {
    return { success: false, reason: `FETCH_EXCEPTION: ${err.message}` };
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORSヘッダー設定（AIエージェントからのアクセスを許可）
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-SOLANA-TX, X-PAYMENT',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // ==========================================
    // 2. 有料コンテンツ提供エンドポイント
    // ==========================================
    if (url.pathname === '/v1/digital-product') {
      // ヘッダーまたはクエリパラメータからトランザクション署名を取得
      const paymentHeader = request.headers.get('X-SOLANA-TX') || 
                            request.headers.get('X-PAYMENT') || 
                            url.searchParams.get('tx');

      // --- 支払い情報がない場合 (HTTP 402 Payment Required) ---
      if (!paymentHeader) {
        return new Response(JSON.stringify({
          status: 402,
          error: "Payment Required",
          price: `${REQUIRED_USDC_AMOUNT} USDC`,
          network: "solana",
          tokenMint: USDC_MINT,
          recipient: RECIPIENT_WALLET,
          instructions_for_agent: {
            step1: `Send ${REQUIRED_USDC_AMOUNT} USDC on Solana to address: ${RECIPIENT_WALLET}`,
            step2: "Attach your transaction signature in the 'X-SOLANA-TX' HTTP Header.",
            step3: "Re-send this request with the header."
          },
          exampleRequest: {
            method: request.method,
            headers: {
              "X-SOLANA-TX": "YOUR_SOLANA_TRANSACTION_SIGNATURE_HERE"
            }
          }
        }), {
          status: 402,
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'X-Accept-Payment': 'USDC/Solana' }
        });
      }

      // --- 送金トランザクションのオンチェーン検証 ---
      const txResult = await verifySolanaUSDCTx(paymentHeader, env);

      if (!txResult.success) {
        return new Response(JSON.stringify({
          success: false,
          status: 402,
          error: "Payment Verification Failed",
          debugReason: txResult.reason,
          instruction_for_agent: "The provided X-SOLANA-TX signature is invalid, expired (>5m), or already used. Please create a NEW payment transaction."
        }), { 
          status: 402, 
          headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
        });
      }

      // --- 決済成功：販売コンテンツのレスポンス返却 ---
      return new Response(JSON.stringify({
        success: true,
        message: "Payment Verified Successfully!",
        productData: {
          title: "YOUR_PRODUCT_TITLE_HERE",
          content: "YOUR_PAYWALL_PROTECTED_CONTENT_OR_SOURCE_CODE_HERE",
          downloadUrl: "https://YOUR_DOMAIN.com/YOUR_PROTECTED_FILE.zip"
        }
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // デフォルト応答
    return new Response("Solana USDC 402 Merchant Gate is Running.", { headers: corsHeaders });
  }
};
