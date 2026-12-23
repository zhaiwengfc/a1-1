# AF1 空中商城 · 3D 外形展示包

按商城 2026-12-21 版清单的 21 个商品 ID 建模。包含 6 款消费级、9 款工业级、6 款 eVTOL 或飞行汽车商品。模型由几何曲面、独立桨叶和 PBR 材质组成，能从各角度观察。未改动原网站。

## 查看模型

- 直接打开随本次交付单独提供的离线 HTML 展厅即可浏览全部商品。在新版 Edge、Chrome、Firefox 或 Safari 中打开，支持搜索、分类、视角切换、自动旋转、桨叶转动和单独保存 GLB。离线版使用浏览器内置的 gzip 解压功能。
- 网页包中的 viewer.html 通过 HTTP 读取同目录下的 models 和 previews。请通过静态服务器打开，直接双击这个文件可能受到浏览器的本地文件读取限制。
- 可将任意 GLB 导入 Blender。模型使用 Y 轴向上、机头朝 +Z 的 glTF 坐标，导入软件可能自动转换坐标轴。Body 为固定部件，Rotor_1 等为独立桨叶，局部原点设置在轴心。节点 extras.axis 和 extras.dir 记录本地转轴与方向，转动由展厅驱动，GLB 本身不含时间轴动画。

## 以后接入商城

这一步尚未在原项目执行。建议保留原图和商品列表的加载逻辑，只在详情页点击「查看 3D」后创建一个 iframe，关闭时移除。部署时将解压后的内容原样放入站点下的 aircraft/ 目录，保留相对路径。模型文件名使用现有的 product.id。

```html
<iframe
  title="DJI Mini 5 Pro 三维外形示意"
  src="./aircraft/viewer.html?id=dji-mini-5-pro&amp;embed=1"
  loading="lazy"
  style="display:block;width:100%;height:460px;border:0;border-radius:16px">
</iframe>
```

- 去掉 embed=1 可显示完整目录。嵌入版仅加载所选一款的 GLB。查看器内置 Three.js r128，和主站脚本在不同页面运行。此查看器专供本包的 GLB 结构，换用第三方模型时应改用通用 glTF 加载器。
- manifest.json 列出商品 ID、原商品名、预览图、模型相对路径、桨叶组件数量、三角面数和文件字节数。合集页面内有相同的清单副本，新增商品时需同步更新。
- 建议在页面保留「外形示意模型」标识。模型没有官方授权或工程精度背书。图像未显示的部位、尺寸、配色、部分支架和旋翼排列经过简化或推测。同类四轴机共享部分基础几何。不能据此判定实物尺寸、载荷、飞行性能或安装关系。

## 范围

大疆机场 4 采用展开式平台及配套飞行器组合。陆地航母展示陆行体和飞行体。Mavic 3 行业系列取 3T 作为代表，盛世龙取 V2000EM 载人构型作为代表。型号名用于对应商城条目，系列款不含每个衍生版。商城中部分商品共用同一图片地址，个别条目使用占位图。本包按型号构型重建，未将商品照片作为贴图。

## 参考资料

- [AF1 商城清单](https://github.com/zhaiwengfc/a1-1/blob/main/data/mall_products.json)
- [极飞 P200](https://www.xa.com/p200-2026/specs)
- [大疆 Matrice 5T](https://enterprise.dji.com/matrice-5t/specs)
- [峰飞 V5000](https://www.autoflight.com/assets/uploads/aircraft/v5000/v5000catalog-en.pdf)
- [峰飞 Prosperity I](https://autoflight.com/assets/uploads/files/autoflight-prosperity-i-specs-062023.pdf)
- [纵横 CW-15](https://pusatdrone.com/wp-content/uploads/JOUAV-CW-15-manual.pdf)
