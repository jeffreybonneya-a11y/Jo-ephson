import { useState, useEffect } from 'react';
import { collection, query, where, orderBy, onSnapshot, limit } from 'firebase/firestore';
import { auth, db } from '@/src/lib/firebase';
import { logFirestoreNotice, isFirestoreQuotaCoolingDown } from '@/src/lib/publicStoreCache';
import { Order } from '@/src/types';
import { deduplicateOrdersList } from '@/src/lib/orderDeduplication';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Smartphone, Clock, CheckCircle2, XCircle, Loader2, Package } from 'lucide-react';
import { format } from 'date-fns';

export default function OrderHistory() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!auth.currentUser || isFirestoreQuotaCoolingDown()) {
      setLoading(false);
      return;
    }

    const q = query(
      collection(db, 'orders'),
      where('userId', '==', auth.currentUser.uid),
      orderBy('createdAt', 'desc'),
      limit(100)
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const orderData = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      } as Order));
      setOrders(deduplicateOrdersList(orderData));
      setLoading(false);
    }, (error) => {
      logFirestoreNotice('OrderHistory', error);
      setLoading(false);
    });

    return unsubscribe;
  }, []);

  const getStatusBadge = (status: string, paymentStatus?: string) => {
    const s = String(status || '').toLowerCase().trim();
    const ps = String(paymentStatus || '').toLowerCase().trim();
    if (s === 'requires_review' || ps === 'requires_review') {
      return <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200 font-bold">Requires Review</Badge>;
    }
    if (s === 'delivered') return <Badge variant="outline" className="bg-green-50 text-green-700 border-green-200">Delivered</Badge>;
    if (s === 'completed') return <Badge variant="outline" className="bg-purple-50 text-purple-700 border-purple-200">Completed</Badge>;
    if (s === 'processing') return <Badge variant="outline" className="bg-blue-50 text-blue-700 border-blue-200">Processing</Badge>;
    if (s === 'accepted') return <Badge variant="outline" className="bg-indigo-50 text-indigo-700 border-indigo-200">Accepted</Badge>;
    if (s === 'paid' || ps === 'success' || ps === 'paid') return <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-200 font-bold">Successful</Badge>;
    switch (s) {
      case 'unpaid': return <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200">UNPAID</Badge>;
      case 'pending': return <Badge variant="outline" className="bg-yellow-50 text-yellow-700 border-yellow-200">Pending</Badge>;
      case 'cancelled': return <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200">Cancelled</Badge>;
      case 'failed': return <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200">Failed</Badge>;
      default: return <Badge variant="outline">{status}</Badge>;
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <Loader2 className="w-10 h-10 text-primary animate-spin mb-4" />
        <p className="text-slate-500">Loading your orders...</p>
      </div>
    );
  }

  return (
    <div className="container mx-auto px-4 py-12 max-w-4xl">
      <div className="flex items-center gap-3 mb-8">
        <Package className="w-8 h-8 text-primary" />
        <h2 className="text-3xl font-bold">Your Orders</h2>
      </div>

      {orders.length === 0 ? (
        <Card className="border-dashed border-2 py-20 text-center">
          <CardContent>
            <Smartphone className="w-12 h-12 text-slate-300 mx-auto mb-4" />
            <h3 className="text-xl font-semibold mb-2">No orders yet</h3>
            <p className="text-slate-500">When you buy data bundles, they will appear here.</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {orders.map((order) => (
            <Card key={order.id} className="overflow-hidden hover:shadow-md transition-shadow">
              <CardContent className="p-0">
                <div className="flex flex-col md:flex-row">
                  <div className="p-6 flex-1">
                    <div className="flex justify-between items-start mb-4">
                      <div>
                        <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-1">
                          Order #{order.id.slice(-6).toUpperCase()}
                        </p>
                        <h3 className="text-xl font-bold">{order.bundleName || order.bundle}</h3>
                      </div>
                      {getStatusBadge(order.status, order.paymentStatus)}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                      <div className="flex items-center gap-2 text-slate-600">
                        <Smartphone className="w-4 h-4" />
                        <div className="flex flex-col">
                          <span className="text-[10px] uppercase font-bold text-slate-400">Recipient</span>
                          <span>{order.recipientPhone || order.phone} ({order.recipientNetwork || order.network})</span>
                        </div>
                      </div>
                      {(order.dataAmount || order.bundle) && (
                        <div className="flex items-center gap-2 text-slate-600">
                          <Package className="w-4 h-4" />
                          <div className="flex flex-col">
                            <span className="text-[10px] uppercase font-bold text-slate-400">Data Amount</span>
                            <span>{order.dataAmount || order.bundle}</span>
                          </div>
                        </div>
                      )}
                      <div className="flex items-center gap-2 text-slate-600">
                        <Clock className="w-4 h-4" />
                        <div className="flex flex-col">
                          <span className="text-[10px] uppercase font-bold text-slate-400">Date</span>
                          <span>{order.createdAt?.toDate ? format(order.createdAt.toDate(), 'MMM d, h:mm a') : 'Just now'}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 text-slate-600">
                        <Package className="w-4 h-4" />
                        <div className="flex flex-col">
                          <span className="text-[10px] uppercase font-bold text-slate-400">Reference</span>
                          <span className="font-mono">{order.referenceCode || order.reference || 'N/A'}</span>
                        </div>
                      </div>
                    </div>
                    
                    {(order.accountIdentifier || order.konamiId) && (
                      <div className="mt-4 p-3 bg-yellow-500/10 border border-yellow-500/20 rounded-xl text-xs space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-yellow-600 dark:text-yellow-400 uppercase">
                            {order.accountIdentifierType === 'email' || (order.accountIdentifier || order.konamiId)?.includes('@')
                              ? 'eFootball Account Email:'
                              : 'KONAMI ID:'}
                          </span>
                          <span className="font-mono font-black text-foreground">
                            {order.accountIdentifier || order.konamiId}
                          </span>
                        </div>
                        {order.platform && (
                          <div className="flex items-center justify-between text-muted-foreground">
                            <span>Platform:</span>
                            <span className="font-bold text-foreground">{order.platform}</span>
                          </div>
                        )}
                        {order.coinAmount && (
                          <div className="flex items-center justify-between text-muted-foreground">
                            <span>Coins:</span>
                            <span className="font-bold text-yellow-600 dark:text-yellow-400">{Number(order.coinAmount).toLocaleString()} Coins</span>
                          </div>
                        )}
                        {order.deliveryNote && (
                          <div className="text-[11px] text-emerald-600 dark:text-emerald-400 pt-1 border-t border-yellow-500/20">
                            <strong>Delivery Note:</strong> {order.deliveryNote}
                          </div>
                        )}
                      </div>
                    )}

                    {order.network === "PC Games" && order.status === "delivered" && (
                      <div className="mt-6 p-4 bg-primary/10 border border-primary/20 rounded-xl">
                        <h4 className="font-bold text-primary mb-2 flex items-center gap-2">
                          <CheckCircle2 className="w-5 h-5" /> Download Your Game
                        </h4>
                        <p className="text-sm text-slate-600 mb-3">Your FC 26 PC Game is ready for download!</p>
                        <a 
                          href="https://mega.nz/folder/8VxmSKwa#UmP1qPm5PaSvMfGTbBFvCQ" 
                          target="_blank" 
                          rel="noopener noreferrer"
                          className="inline-block bg-primary text-secondary font-bold py-2 px-4 rounded-lg hover:bg-primary/90 transition-colors uppercase tracking-wider"
                        >
                          DOWNLOAD GAME HERE
                        </a>
                      </div>
                    )}
                  </div>
                  <div className="bg-slate-50 p-6 md:w-48 flex flex-col justify-center items-center border-t md:border-t-0 md:border-l">
                    <span className="text-xs text-slate-500 mb-1">Amount Sent</span>
                    <span className="text-2xl font-bold">GHS {Number(order.amountSent || order.amount || 0).toFixed(2)}</span>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
