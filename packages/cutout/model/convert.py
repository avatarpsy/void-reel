"""Turns BiRefNet_lite's half-precision ONNX file into one a browser's graphics card can run.

    python convert.py model_fp16.onnx out.onnx

The weights are untouched. What changes is how three steps are written down:
- cutting the picture into 32x32 tiles was up to 1024 slices joined back together, now one reshape;
- the deformable layers looked up all their sample points at once (400 MB layers), now a few at a time;
- everything that hangs only on the picture's size is worked out here instead of on every run.
The picture is scaled to 1024 x 1024. That size is part of the published file (its window layout), it cannot be made smaller here.
Needs numpy, protobuf and onnxruntime.
"""
import sys
import numpy as np
import onnxruntime as o
from onnx_min import C, load

def const(g,name,arr):
    t=g.initializer.add(); t.name=name; t.dims.extend(np.shape(arr)); t.data_type=7; t.raw_data=np.asarray(arr,np.int64).tobytes()
def run_fixed(m,z,only=None):
    """Values that do not depend on the picture's content, from one run at z x z."""
    g=m.graph; dep={i.name for i in g.input}
    for n in g.node:
        if n.op_type!='Shape' and any(i in dep for i in n.input): dep.update(n.output)
    fixed={x for n in g.node for x in n.output if x not in dep}; live=[n for n in g.node if any(x in dep for x in n.output)]
    want=sorted({i for n in live for i in n.input if i in fixed})
    p=C['Model'](); p.CopyFrom(m)
    for v in list(p.graph.input)+list(p.graph.output):
        for d_ in v.type.tensor_type.shape.dim:
            if d_.dim_value==1024: d_.dim_value=z
    del p.graph.value_info[:]
    for w in want: p.graph.output.add().name=w
    so=o.SessionOptions(); so.log_severity_level=3; so.graph_optimization_level=o.GraphOptimizationLevel.ORT_DISABLE_ALL
    r=o.InferenceSession(p.SerializeToString(),so,providers=['CPUExecutionProvider']).run(want,{g.input[0].name:np.zeros((1,3,z,z),np.float32)})
    return dict(zip(want,r)),live
T={'float32':1,'uint8':2,'int32':6,'int64':7,'bool':9,'float16':10}
BUDGET=64<<20   # the largest layer a deformable step may make
def deform(g,V,z):
    pro={x:n for n in g.node for x in n.output}; con={}; [con.setdefault(i,[]).append(n) for n in g.node for i in n.input]; weights={i.name:i for i in g.initializer}
    arr=lambda x:V[x] if x in V else np.frombuffer(weights[x].raw_data,{7:np.int64,10:np.float16,1:np.float32}[weights[x].data_type]).reshape(list(weights[x].dims))
    def put(name,v):
        v=np.asarray(v); t=g.initializer.add(); t.name=name; t.dims.extend(v.shape); t.data_type={'float16':10,'float32':1,'int64':7,'int32':6}[str(v.dtype)]; t.raw_data=v.tobytes(); return name
    swap={}; made=0
    for conv in [n for n in g.node if n.name.endswith('/regular_conv/Conv') or (n.op_type=='Conv' and n.name.endswith('atrous_conv/Conv'))]:
        P=conv.name[:-4]; out=[]; made+=1; Q=P+'d/'
        def op(t,ins,o,**at):
            n=C['Node'](op_type=t,input=ins,output=[Q+o],name=Q+o)
            for k,v in at.items():
                x=n.attribute.add(); x.name=k
                if isinstance(v,list): x.type=7; x.ints.extend(v)
                else: x.type=2; x.i=v
            out.append(n); return Q+o
        K=lambda name,v:put(Q+name,v)
        feat=pro[P+'Pad_output_0'].input[0]; add=pro[P+'Add_output_0']; grid=next(arr(i) for i in add.input if i in V); off=pro[next(i for i in add.input if i not in V)].input[0]; mod=P+'Mul_output_0'
        W=arr(conv.input[1]); O,Cn=W.shape[:2]; _,_,n,_,h,w=grid.shape; ph,pw=[int(d) for d in arr(pro[pro[P+'Transpose_output_0'].input[0]].input[1])[3:]] ; pads=[K('pads',arr(pro[P+'Pad_output_0'].input[1]))]
        # a sample point's place = its row or column + the filter's own step: two thin tables instead of one full one
        gy,gx_=grid[0,0,:,0,0,0].astype(np.float32),grid[0,0,:,1,0,0].astype(np.float32); ph,pw,h,w=[ph-h+h*z//1024,pw-w+w*z//1024,h*z//1024,w*z//1024]
        A=np.zeros((1,2*n,h,1),np.float32); B=np.zeros((1,2*n,1,w),np.float32); A[0,0::2,:,0]=gy[:,None]+np.arange(h); B[0,1::2,0,:]=gx_[:,None]+np.arange(w)
        if z==1024: assert np.array_equal((A+B).astype(np.float16),grid.reshape(1,2*n,h,w))
        rows=op('Reshape',[op('Transpose',[op('Pad',[feat,*pads],'pad')],'nhwc',perm=[0,2,3,1]),K('hw',np.int64([ph*pw,Cn]))],'rows')
        pos=op('Add',[op('Add',[op('Cast',[off],'off32',to=1),K('rows_',A)],'posy'),K('cols',B)],'pos')
        pos=op('Reshape',[op('Transpose',[pos],'poslast',perm=[0,2,3,1]),K('ps',np.int64([h*w,n,2]))],'p')
        mo=op('Reshape',[op('Transpose',[mod],'modlast',perm=[0,2,3,1]),K('ms',np.int64([h*w,n,1]))],'m')
        fl=op('Floor',[pos],'floor'); fr=op('Cast',[op('Sub',[pos,fl],'frac'),],'f',to=10)
        step=max(1,min(n,BUDGET//(h*w*Cn*2))); total=None; one=K('one',np.float32([1])); hone=K('hone',np.float16([1])); lo=K('lo',np.float32(0)); hy=K('hy',np.float32(ph-1)); hx=K('hx',np.float32(pw-1)); wide=K('wide',np.float32([pw])); flatv=K('flat',np.int64([-1])); co=K('co',np.int64([-1,1])); ax=K('ax',np.int64([1,2])); a2=K('a2',np.int64([2])); 
        for k in range(0,n,step):
            e=min(n,k+step); c='c%d_'%k
            cut=lambda x,j,o:op('Slice',[x,K(c+o+'s',np.int64([k,j])),K(c+o+'e',np.int64([e,j+1])),ax],c+o)
            y,x,fy,fx=cut(fl,0,'y'),cut(fl,1,'x'),cut(fr,0,'fy'),cut(fr,1,'fx'); mk=cut(mo,0,'mk')
            y0,y1=[op('Mul',[op('Clip',[v,lo,hy],c+'cy'+t),wide],c+'ry'+t) for v,t in((y,'0'),(op('Add',[y,one],c+'yy'),'1'))]
            x0,x1=[op('Clip',[v,lo,hx],c+'cx'+t) for v,t in((x,'0'),(op('Add',[x,one],c+'xx'),'1'))]
            wy1=op('Mul',[fy,mk],c+'wy1'); wy0=op('Sub',[mk,wy1],c+'wy0'); gx=op('Sub',[hone,fx],c+'gx'); acc=None
            for t,yy,xx,wy,wx in(('00',y0,x0,wy0,gx),('01',y0,x1,wy0,fx),('10',y1,x0,wy1,gx),('11',y1,x1,wy1,fx)):
                i=op('Cast',[op('Reshape',[op('Add',[yy,xx],c+t+'i'),flatv],c+t+'l')],c+t+'n',to=6)
                v=op('Mul',[op('Gather',[rows,i],c+t+'g',axis=0),op('Reshape',[op('Mul',[wy,wx],c+t+'w'),co],c+t+'wc')],c+t+'v')
                acc=v if acc is None else op('Add',[acc,v],c+t+'a')
            part=op('MatMul',[op('Reshape',[acc,K(c+'sh',np.int64([h*w,(e-k)*Cn]))],c+'in'),K(c+'W',W.reshape(O,Cn,n)[:,:,k:e].transpose(2,1,0).reshape(-1,O).copy())],c+'o')
            total=part if total is None else op('Add',[total,part],c+'t')
        fin=op('Reshape',[op('Transpose',[total],'back',perm=[1,0]),K('os',np.int64([1,O,h,w]))],'out')
        assert len(conv.input)==2; out[-1].output[0]=conv.output[0]; swap[conv.name]=out
    nodes=[]
    for n in g.node: nodes+=swap.get(n.name,[n])
    del g.node[:]; g.node.extend(nodes); return made
def tiles(g,z):
    for n in g.node:
        if n.op_type=='Split' and len(n.output)==1: n.op_type='Identity'; del n.input[1:]; del n.attribute[:]
    pro={x:n for n in g.node for x in n.output}; done=0
    for n in list(g.node):
        if n.op_type!='Concat' or len(n.input)<=8: continue
        u=pro[n.input[0]]; s2=pro.get(u.input[0]); s1=s2 and pro.get(s2.input[0])
        if not s1 or (u.op_type,s2.op_type,s1.op_type)!=('Unsqueeze','Split','Split'): continue
        k=int(round(len(n.input)**.5)); p=z//k; x=s1.input[0]; q=n.output[0]; b=q+'_t'
        const(g,b+'1',[3,k,p,k,p]); const(g,b+'2',[1,3*k*k,p,p])
        i=list(g.node).index(n); new=[C['Node'](op_type='Reshape',input=[x,b+'1'],output=[b+'a'],name=b+'A'),C['Node'](op_type='Transpose',input=[b+'a'],output=[b+'b'],name=b+'B'),C['Node'](op_type='Reshape',input=[b+'b',b+'2'],output=[q],name=b+'C')]
        a=new[1].attribute.add(); a.name='perm'; a.type=7; a.ints.extend([3,1,0,2,4])
        nodes=list(g.node); nodes[i:i+1]=new; del g.node[:]; g.node.extend(nodes); done+=1
    return done
def prune(g,first=False):
    used=set(); keep=[]; outs={x.name for x in g.output}
    for n in reversed(list(g.node)):
        if any(x in used or x in outs for x in n.output): keep.append(n); used.update(n.input)
    keep.reverse(); del g.node[:]; g.node.extend(keep)
    ini=[i for i in g.initializer if i.name in used]; del g.initializer[:]; g.initializer.extend(ini)
def sums(g):
    nodes=[]
    for n in g.node:
        if n.op_type!='Sum': nodes.append(n); continue
        t=n.input[0]
        for j,x in enumerate(n.input[1:]): q=n.output[0]+('' if j==len(n.input)-2 else '_s%d'%j); nodes.append(C['Node'](op_type='Add',input=[t,x],output=[q],name=q)); t=q
    del g.node[:]; g.node.extend(nodes)
def convert(src,dst,z=1024):
    m=load(src); g=m.graph; V,_=run_fixed(m,1024)
    print(tiles(g,z),'tilings',deform(g,V,z),'deformable steps'); prune(g); sums(g)
    V,live=run_fixed(m,z)
    for w,v in V.items(): t=g.initializer.add(); t.name=w; t.dims.extend(v.shape); t.data_type=T[str(v.dtype)]; t.raw_data=v.tobytes()
    del g.node[:]; g.node.extend(live)
    same={}; to={}
    for i in g.initializer: to[i.name]=same.setdefault((i.data_type,tuple(i.dims),i.raw_data or tuple(i.int64_data)),i.name)
    for n in g.node: n.input[:]=[to.get(x,x) for x in n.input]
    prune(g); del g.value_info[:]
    for v in list(g.input)+list(g.output):
        for d_ in v.type.tensor_type.shape.dim:
            if d_.dim_value==1024: d_.dim_value=z
    m.graph.name='BiRefNet_lite, rewritten for browsers (same weights)'
    open(dst,'wb').write(m.SerializeToString()); print(len(g.node),'steps')
if __name__=='__main__': convert(sys.argv[1],sys.argv[2])
